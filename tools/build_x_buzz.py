#!/usr/bin/env python3
"""Aggregate raw X/Twitter posts into data/x-buzz.json for Pump Radar.

Input posts may be:
  - a JSON list of post objects, or
  - a JSON object with { "data": [posts], "includes": { "users": [...] } }
    (the X API / connector shape; includes.users is used to resolve author_id), or
  - a JSON object with { "posts": [...] }.

Each post should include some of: text (or note_tweet.text / full_text),
url or id, author username (or author.username / author_id + includes),
public_metrics (like_count, retweet_count / repost_count), created_at.

Usage:
  python3 tools/build_x_buzz.py \\
    --posts /workspace/xbuzz-raw.json \\
    --prev data/x-buzz.json \\
    --out data/x-buzz.json \\
    --window-minutes 30

  --prev is optional on the first run (every ticker is marked is_new).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

TICKER_RE = re.compile(r"\$([A-Za-z][A-Za-z0-9]{1,11})\b")
HASHTAG_RE = re.compile(r"#([A-Za-z][A-Za-z0-9_]{1,29})\b")
# Solana base58 (no 0, O, I, l), 32–44 chars. Many pump.fun mints end in "pump".
MINT_RE = re.compile(r"\b([1-9A-HJ-NP-Za-km-z]{32,44})\b")
URL_AUTHOR_RE = re.compile(r"https?://(?:x|twitter)\.com/([^/]+)/status/", re.I)
LAUNCH_RE = re.compile(
    r"\b(just launched|launched|new ca|new ticker|new pair|contract address|\bca:|mint:|"
    r"bonding curve|fair launch|graduat)\b",
    re.I,
)

# Common cashtags that are not useful memecoin leads.
SKIP_TICKERS = {
    "USD", "USDT", "USDC", "SOL", "BTC", "ETH", "BNB", "XRP", "DOGE", "ADA",
    "CA", "FYI", "GM", "GN", "WTF", "LOL", "LMAO", "OMG", "NFT", "DEX", "ATH",
    "ATL", "API", "CEO", "CTO", "TVL", "APY", "APR", "ROI", "USD1", "WETH",
    "WSOL", "THE", "FOR", "AND", "YOU", "NEW", "THIS", "JUST", "NOT", "ARE",
    "BUT", "ALL", "NOW", "OUT", "CAN", "GET", "ONE", "DAY", "BUY", "SELL",
    "PUMPFUN", "MEMECOIN", "MEMECOINS", "CRYPTO", "TOKEN", "COIN", "AIRDROP",
}

SKIP_TOPICS = {t.lower() for t in SKIP_TICKERS} | {
    "solana", "crypto", "memecoin", "memecoins", "token", "coin", "trading",
    "bitcoin", "ethereum",
}

TOPIC_PHRASES = [
    "pump.fun",
    "pumpfun",
    "bonding curve",
    "just launched",
    "fair launch",
    "contract address",
    "memecoin season",
    "solana memecoin",
]


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def parse_time(value: Any) -> datetime | None:
    if not value:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    s = str(value).strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def iso(dt: datetime | None) -> str | None:
    if not dt:
        return None
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def username_from_url(url: str) -> str:
    m = URL_AUTHOR_RE.search(url or "")
    if not m:
        return ""
    user = m.group(1)
    if user.lower() in {"i", "intent", "search"}:
        return ""
    return user


def post_text(p: dict) -> str:
    note = p.get("note_tweet") or p.get("noteTweet") or {}
    if isinstance(note, dict) and note.get("text"):
        return str(note["text"])
    for key in ("full_text", "fullText", "text", "body"):
        if p.get(key):
            return str(p[key])
    return ""


def post_url(p: dict) -> str:
    if p.get("url"):
        return str(p["url"])
    pid = p.get("id") or p.get("post_id") or p.get("rest_id")
    author = author_username(p, {})
    if pid and author:
        return f"https://x.com/{author}/status/{pid}"
    if pid:
        return f"https://x.com/i/status/{pid}"
    return ""


def author_username(p: dict, users: dict[str, dict]) -> str:
    if isinstance(p.get("author"), str) and p["author"]:
        return p["author"].lstrip("@")
    if isinstance(p.get("author"), dict):
        u = p["author"].get("username") or p["author"].get("userName") or ""
        if u:
            return str(u).lstrip("@")
    for key in ("username", "author_username", "authorUsername", "user"):
        v = p.get(key)
        if isinstance(v, str) and v:
            return v.lstrip("@")
        if isinstance(v, dict) and v.get("username"):
            return str(v["username"]).lstrip("@")
    aid = str(p.get("author_id") or p.get("authorId") or "")
    if aid and aid in users:
        return str(users[aid].get("username") or "").lstrip("@")
    return username_from_url(str(p.get("url") or ""))


def metrics(p: dict) -> tuple[int, int]:
    m = p.get("public_metrics") or p.get("publicMetrics") or p.get("metrics") or {}
    likes = int(m.get("like_count") or m.get("likeCount") or m.get("likes") or p.get("likes") or 0)
    reposts = int(
        m.get("retweet_count")
        or m.get("repost_count")
        or m.get("retweetCount")
        or m.get("reposts")
        or p.get("reposts")
        or 0
    )
    return likes, reposts


def _collect_envelope(obj: dict, rows: list, users: dict[str, dict]) -> bool:
    """If obj is a response envelope, collect its users and posts and return True."""
    if isinstance(obj.get("includes"), dict):
        for u in obj["includes"].get("users") or []:
            if isinstance(u, dict) and u.get("id"):
                users[str(u["id"])] = u
    if isinstance(obj.get("data"), list):
        rows.extend(obj["data"])
        return True
    if isinstance(obj.get("posts"), list):
        rows.extend(obj["posts"])
        return True
    if isinstance(obj.get("data"), dict) and isinstance(obj["data"].get("data"), list):
        inner = obj["data"]
        if isinstance(inner.get("includes"), dict):
            for u in inner["includes"].get("users") or []:
                if isinstance(u, dict) and u.get("id"):
                    users[str(u["id"])] = u
        rows.extend(inner["data"])
        return True
    if "meta" in obj and not post_text(obj) and not obj.get("id"):
        # Empty X API search envelope (e.g. {"meta": {"result_count": 0}})
        return True
    return False


def normalize_posts(raw: Any) -> list[dict]:
    users: dict[str, dict] = {}
    rows: list = []
    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict) and _collect_envelope(item, rows, users):
                continue
            rows.append(item)
    elif isinstance(raw, dict):
        _collect_envelope(raw, rows, users)
    else:
        raise SystemExit("Raw posts JSON must be a list or an object with data/posts")

    out = []
    seen = set()
    for p in rows:
        if not isinstance(p, dict):
            continue
        text = post_text(p)
        url = post_url(p)
        author = author_username(p, users)
        if not url and p.get("id"):
            url = f"https://x.com/{author or 'i'}/status/{p['id']}"
        pid = str(p.get("id") or url)
        if not pid or pid in seen:
            continue
        if not text:
            continue
        seen.add(pid)
        likes, reposts = metrics(p)
        out.append({
            "id": pid,
            "text": text,
            "url": url,
            "author": author,
            "likes": likes,
            "reposts": reposts,
            "created_at": iso(parse_time(p.get("created_at") or p.get("createdAt"))) or "",
        })
    return out


def extract_tickers(text: str) -> list[str]:
    found = []
    for m in TICKER_RE.finditer(text):
        sym = m.group(1).upper()
        if sym not in SKIP_TICKERS and sym not in found:
            found.append(sym)
    # Also honor entities-style cashtags already in text only; we don't need more
    return found


def looks_like_solana_mint(token: str, text: str) -> bool:
    if len(token) < 32 or len(token) > 44:
        return False
    # URLs, tx signatures, and random base58 often sneak in. Prefer pump.fun mints
    # or strings explicitly labeled as a contract / CA / mint.
    if token.lower().endswith("pump"):
        return True
    window = text
    idx = text.find(token)
    if idx >= 0:
        window = text[max(0, idx - 40): idx + len(token) + 12]
    return bool(re.search(r"(?i)\b(ca|mint|contract|address)\b", window))


def extract_mints(text: str) -> list[str]:
    found = []
    for m in MINT_RE.finditer(text):
        tok = m.group(1)
        if looks_like_solana_mint(tok, text) and tok not in found:
            found.append(tok)
    return found


def clip(text: str, n: int = 200) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) <= n:
        return text
    return text[: n - 1].rstrip() + "…"


def sample_from(posts: list[dict], limit: int = 3) -> list[dict]:
    ranked = sorted(posts, key=lambda p: (p["likes"] + p["reposts"], p["created_at"]), reverse=True)
    samples = []
    for p in ranked[:limit]:
        samples.append({
            "url": p["url"],
            "author": p["author"],
            "text": clip(p["text"], 200),
            "likes": p["likes"],
            "reposts": p["reposts"],
            "created_at": p["created_at"],
        })
    return samples


def build(posts: list[dict], prev: dict | None, window_minutes: int) -> dict:
    prev = prev or {}
    prev_tickers = { (t.get("symbol") or "").upper(): t for t in prev.get("tickers") or [] if t.get("symbol") }

    by_ticker: dict[str, dict] = {}
    mint_for: dict[str, Counter] = defaultdict(Counter)
    ticker_posts: dict[str, list] = defaultdict(list)
    topic_counts: Counter = Counter()
    topic_posts: dict[str, dict] = {}
    launches: list[dict] = []

    for p in posts:
        text = p["text"]
        tickers = extract_tickers(text)
        mints = extract_mints(text)
        for sym in tickers:
            bucket = by_ticker.setdefault(sym, {"mentions": 0, "engagement": 0, "posts": []})
            bucket["mentions"] += 1
            bucket["engagement"] += p["likes"] + p["reposts"]
            ticker_posts[sym].append(p)
            for mint in mints:
                mint_for[sym][mint] += 1
        # topics: hashtags + fixed phrases
        for tag in HASHTAG_RE.findall(text):
            phrase = tag
            key = phrase.lower()
            if key in SKIP_TOPICS or key.upper() in SKIP_TICKERS:
                continue
            topic_counts[phrase.lower()] += 1
            topic_posts.setdefault(phrase.lower(), {**p, "_phrase": phrase})
        for phrase in TOPIC_PHRASES:
            if phrase.lower() in text.lower():
                topic_counts[phrase.lower()] += 1
                topic_posts.setdefault(phrase.lower(), {**p, "_phrase": phrase})
        if mints and (LAUNCH_RE.search(text) or any(m.lower().endswith("pump") for m in mints)):
            launches.append({
                "symbol": tickers[0] if tickers else None,
                "mint": mints[0],
                "post_url": p["url"],
                "author": p["author"],
                "created_at": p["created_at"],
            })

    tickers_out = []
    for sym, bag in by_ticker.items():
        prev_row = prev_tickers.get(sym)
        mentions = bag["mentions"]
        mentions_prev = int(prev_row["mentions"]) if prev_row and prev_row.get("mentions") is not None else 0
        velocity = round(mentions / max(mentions_prev, 1), 2)
        first_seen = (prev_row or {}).get("first_seen_at")
        times = [parse_time(p["created_at"]) for p in ticker_posts[sym]]
        times = [t for t in times if t]
        earliest = min(times) if times else utcnow()
        if not first_seen:
            first_seen = iso(earliest)
        is_new = prev_row is None
        mint = None
        if mint_for[sym]:
            mint = mint_for[sym].most_common(1)[0][0]
        tickers_out.append({
            "symbol": sym,
            "mint": mint,
            "mentions": mentions,
            "mentions_prev": mentions_prev,
            "velocity": velocity,
            "engagement": bag["engagement"],
            "first_seen_at": first_seen,
            "is_new": is_new,
            "sample_posts": sample_from(ticker_posts[sym], 3),
        })

    tickers_out.sort(key=lambda t: (t["velocity"], t["mentions"], t["engagement"]), reverse=True)

    topics_out = []
    for key, count in topic_counts.most_common(20):
        src = topic_posts.get(key) or {}
        topics_out.append({
            "phrase": src.get("_phrase") or key,
            "mentions": count,
            "sample_post_url": src.get("url") or "",
        })

    # de-dupe launches by mint, keep earliest
    seen_mints = set()
    launches_out = []
    launches.sort(key=lambda x: x.get("created_at") or "")
    for row in launches:
        if row["mint"] in seen_mints:
            continue
        seen_mints.add(row["mint"])
        launches_out.append(row)
    launches_out = list(reversed(launches_out))[:25]

    return {
        "updated_at": iso(utcnow()),
        "window_minutes": int(window_minutes),
        "tickers": tickers_out,
        "topics": topics_out,
        "new_launches": launches_out,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Build data/x-buzz.json from raw X posts")
    ap.add_argument("--posts", required=True, help="Path to raw posts JSON")
    ap.add_argument("--prev", help="Previous data/x-buzz.json (for velocity / is_new / first_seen_at)")
    ap.add_argument("--out", required=True, help="Output path for the new x-buzz.json")
    ap.add_argument("--window-minutes", type=int, default=30, help="Search window length, stored in the file")
    args = ap.parse_args(argv)

    posts_raw = load_json(Path(args.posts))
    # Allow a list of API envelopes (several searches concatenated)
    if isinstance(posts_raw, list) and posts_raw and isinstance(posts_raw[0], dict) and (
        "data" in posts_raw[0] or "includes" in posts_raw[0]
    ):
        posts: list[dict] = []
        seen = set()
        for envelope in posts_raw:
            for p in normalize_posts(envelope):
                if p["id"] in seen:
                    continue
                seen.add(p["id"])
                posts.append(p)
    else:
        posts = normalize_posts(posts_raw)

    prev = None
    if args.prev:
        prev_path = Path(args.prev)
        if prev_path.exists():
            prev = load_json(prev_path)

    payload = build(posts, prev, args.window_minutes)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(
        f"Wrote {out} — {len(posts)} posts, "
        f"{len(payload['tickers'])} tickers, "
        f"{len(payload['topics'])} topics, "
        f"{len(payload['new_launches'])} launches, "
        f"window={payload['window_minutes']}m",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
