/* Pump Radar — static, client-side Solana meme dashboard. */
"use strict";

const REFRESH_MS = 25000;
const REDDIT_MS = 120000;
const XBUZZ_MS = 60000;
const XBUZZ_STALE_MS = 2 * 3600 * 1000;
const GRAD_FDV = 69000;
const AUTO_WATCH_N = 10;
const LS_PINS = "pump-radar-pins-v1";
const LS_CACHE = "pump-radar-cache-v1";
const DEX = "https://api.dexscreener.com";
const GT = "https://api.geckoterminal.com/api/v2";
const ARCTIC = "https://arctic-shift.photon-reddit.com/api/posts/search";
const REDDIT_SUBS = ["SatoshiStreetBets", "CryptoMoonShots", "memecoins", "solana", "pumpfun"];
const SKIP_MINTS = new Set([
  "so11111111111111111111111111111111111111112",
  "epjfwwd5aufqssqem2qn1xzybapc8g4weggkwytdt1v",
  "es9vmfrzacermjfrf4h2fyd4kconky11mcce8benwnyb",
  "usd1ttk2f7ebszs89ef8jz1tjzcrfysa88k2qtngm", // USD1-like; harmless if wrong
]);
const TICKER_RE = /\$([A-Za-z][A-Za-z0-9]{1,11})\b/g;
const MINT_RE = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;

const state = {
  tab: "trending",
  tokens: new Map(), // id -> token
  posts: [],
  pins: loadPins(),
  filter: "",
  searchHits: [],
  sources: {
    dex: { status: "idle", detail: "DexScreener" },
    gt: { status: "idle", detail: "GeckoTerminal" },
    reddit: { status: "idle", detail: "Reddit (Arctic Shift)" },
    xbuzz: { status: "idle", detail: "X Buzz" },
    pump: { status: "blocked", detail: "Pump.fun API blocked by CORS" },
    fomo: { status: "blocked", detail: "FOMO has no public keyless API" },
  },
  xBuzz: null,
  lastOk: 0,
  nextDue: 0,
  busy: false,
  fromCache: false,
};

init();

function init() {
  restoreCache();
  bind();
  renderAll();
  refreshAll(true);
  setInterval(tick, 250);
  setInterval(() => refreshReddit().then(renderSocial), REDDIT_MS);
  setInterval(() => refreshXBuzz().then(() => { renderSources(); renderXBuzz(); renderLists(); }), XBUZZ_MS);
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

function bind() {
  document.querySelectorAll(".tabs [data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setTab(btn.dataset.tab));
  });
  document.getElementById("btn-refresh").addEventListener("click", () => refreshAll(true));
  const search = document.getElementById("search");
  search.addEventListener("input", () => {
    state.filter = search.value.trim();
    renderLists();
    renderSocial();
    renderXBuzz();
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runSearch(search.value.trim());
    }
  });
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-close-sheet]")) closeSheet();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeSheet();
  });
}

function tick() {
  const el = document.getElementById("countdown");
  const left = Math.max(0, Math.ceil((state.nextDue - Date.now()) / 1000));
  if (!state.busy) el.textContent = state.nextDue ? `${left}s` : "go";
  const line = document.getElementById("updated-line");
  if (state.lastOk) {
    const ago = Math.max(0, Math.round((Date.now() - state.lastOk) / 1000));
    const stale = ago > 90;
    line.classList.toggle("stale", stale);
    line.textContent = `${stale ? "Stale · " : ""}Updated ${ago < 5 ? "just now" : ago < 60 ? ago + "s ago" : Math.round(ago / 60) + "m ago"}${state.fromCache && ago < 3 ? " (cached)" : ""} · auto ${Math.round(REFRESH_MS / 1000)}s`;
  }
}

async function refreshAll(manual) {
  if (state.busy && !manual) return;
  state.busy = true;
  document.getElementById("btn-refresh").classList.add("busy");
  document.getElementById("countdown").textContent = "…";
  try {
    await Promise.all([
      refreshMarket(),
      state.posts.length && !manual ? Promise.resolve() : refreshReddit(),
      refreshXBuzz(),
    ]);
    rescoreAll();
    state.lastOk = Date.now();
    state.fromCache = false;
    persistCache();
  } catch (err) {
    console.warn(err);
  } finally {
    state.busy = false;
    document.getElementById("btn-refresh").classList.remove("busy");
    state.nextDue = Date.now() + REFRESH_MS;
    renderAll();
    if (!refreshAll._loop) {
      refreshAll._loop = true;
      setTimeout(function loop() {
        refreshAll(false).finally(() => setTimeout(loop, REFRESH_MS));
      }, REFRESH_MS);
    }
  }
}

/* ---------- fetch helpers ---------- */

async function fetchJson(url, { timeout = 20000, headers, retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        credentials: "omit",
        headers: Object.assign({ Accept: "application/json" }, headers || {}),
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) {}
      if (!res.ok) {
        const err = new Error(`${res.status} ${url}`);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    } catch (err) {
      lastErr = err;
      if (err && err.status === 429) break;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 400 + attempt * 400));
    } finally {
      clearTimeout(t);
    }
  }
  throw lastErr;
}

function setSource(key, status, detail) {
  const cur = state.sources[key] || { detail: key };
  state.sources[key] = { status, detail: detail || cur.detail };
}

/* ---------- market data ---------- */

async function refreshMarket() {
  const [dexPack, gtPack] = await Promise.all([loadDexDiscovery(), loadGecko()]);
  const incoming = [];
  incoming.push(...gtPack.tokens);
  incoming.push(...dexPack.pairs);

  const need = new Set();
  for (const p of dexPack.addresses) need.add(p);
  for (const pin of state.pins) need.add(pin);
  for (const t of incoming) if (t.address) need.add(t.address);
  for (const t of incoming) if (t.address) need.delete(t.address);
  // Re-collect addresses that have no price yet
  const have = new Set(incoming.filter((t) => t.priceUsd > 0 || t.fdv > 0).map((t) => t.address));
  const enrich = [];
  for (const a of dexPack.addresses) if (!have.has(a)) enrich.push(a);
  for (const a of state.pins) if (!have.has(a)) enrich.push(a);
  for (const hit of state.searchHits) if (hit.address && !have.has(hit.address)) enrich.push(hit.address);
  for (const mint of buzzMints()) if (!have.has(mint)) enrich.push(mint);

  const extra = await loadDexTokens(unique(enrich));
  incoming.push(...extra);

  const merged = new Map();
  for (const t of incoming) {
    try { upsertToken(merged, t); } catch (err) { console.warn("upsert", t && t.address, err); }
  }
  for (const [id, prev] of state.tokens) {
    if (state.pins.includes(id) && !merged.has(id)) merged.set(id, prev);
  }
  for (const t of merged.values()) {
    try { t.signal = scoreToken(t); } catch (err) { console.warn("score", t.address, err); t.signal = t.signal || { score: 0, parts: [], reasons: [], flags: ["Score failed"], zone: "caution", zoneLabel: "Caution", entry: "Could not score this token.", tp1: 0, tp2: 0, sl: 0 }; }
  }
  state.tokens = merged;
}

async function loadDexDiscovery() {
  const addresses = [];
  const pairs = [];
  try {
    const [profiles, boosts] = await Promise.all([
      fetchJson(`${DEX}/token-profiles/latest/v1`),
      fetchJson(`${DEX}/token-boosts/top/v1`),
    ]);
    const solProfiles = (Array.isArray(profiles) ? profiles : []).filter((x) => x.chainId === "solana" && x.tokenAddress);
    const solBoosts = (Array.isArray(boosts) ? boosts : []).filter((x) => x.chainId === "solana" && x.tokenAddress);
    for (const p of solProfiles) {
      addresses.push(p.tokenAddress);
      pairs.push(stubFromProfile(p, "profile"));
    }
    for (const p of solBoosts) {
      addresses.push(p.tokenAddress);
      pairs.push(stubFromProfile(p, "boost"));
    }
    const enriched = await loadDexTokens(unique(addresses));
    setSource("dex", "ok", `DexScreener · ${enriched.length || addresses.length} Solana tokens`);
    return { addresses: unique(addresses), pairs: enriched.length ? enriched.map((t, i, arr) => {
      // attach boost/profile socials onto enriched
      return t;
    }).map((t) => decorateFromMeta(t, solProfiles, solBoosts)) : pairs };
  } catch (err) {
    setSource("dex", "err", `DexScreener failed${err.status ? " (" + err.status + ")" : ""}`);
    return { addresses: [], pairs: [] };
  }
}

function stubFromProfile(p, kind) {
  return {
    address: p.tokenAddress,
    chain: "solana",
    name: "",
    symbol: "",
    image: typeof p.icon === "string" && p.icon.startsWith("http") ? p.icon : "",
    socials: linksToSocials(p.links),
    description: p.description || "",
    sources: new Set([kind]),
    boostAmount: p.totalAmount || p.amount || 0,
    dexUrl: p.url || `https://dexscreener.com/solana/${p.tokenAddress}`,
  };
}

function decorateFromMeta(t, profiles, boosts) {
  const addr = t.address;
  const pr = profiles.find((x) => x.tokenAddress === addr);
  const bo = boosts.find((x) => x.tokenAddress === addr);
  if (pr) {
    t.sources.add("profile");
    if (!t.image && typeof pr.icon === "string" && pr.icon.startsWith("http")) t.image = pr.icon;
    t.socials = mergeSocials(t.socials, linksToSocials(pr.links));
    if (pr.description && !t.description) t.description = pr.description;
  }
  if (bo) {
    t.sources.add("boost");
    t.boostAmount = bo.totalAmount || bo.amount || t.boostAmount || 0;
    t.socials = mergeSocials(t.socials, linksToSocials(bo.links));
  }
  return t;
}

function linksToSocials(links) {
  if (!Array.isArray(links)) return [];
  return links.map((l) => {
    const url = l.url || l;
    if (typeof url !== "string") return null;
    const type = (l.type || l.label || guessSocial(url) || "link").toLowerCase();
    return { type, url };
  }).filter(Boolean);
}

function guessSocial(url) {
  const u = url.toLowerCase();
  if (u.includes("x.com") || u.includes("twitter.com")) return "twitter";
  if (u.includes("t.me") || u.includes("telegram")) return "telegram";
  if (u.includes("discord")) return "discord";
  return "website";
}

function mergeSocials(a, b) {
  const out = [];
  const seen = new Set();
  for (const s of [...(a || []), ...(b || [])]) {
    if (!s || !s.url) continue;
    const key = String(s.url).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type: s.type || "link", url: s.url });
  }
  return out;
}

async function loadDexTokens(addresses) {
  const out = [];
  const chunks = chunk(addresses.filter((a) => a && !SKIP_MINTS.has(a.toLowerCase())), 30);
  for (const group of chunks) {
    try {
      const data = await fetchJson(`${DEX}/tokens/v1/solana/${group.join(",")}`);
      const rows = Array.isArray(data) ? data : [];
      const best = pickBestPairs(rows);
      for (const p of best) out.push(fromDexPair(p));
    } catch (err) {
      console.warn("dex tokens batch failed", err);
    }
  }
  return out;
}

function pickBestPairs(pairs) {
  const map = new Map();
  for (const p of pairs || []) {
    if (!p || p.chainId && p.chainId !== "solana") continue;
    const addr = (p.baseToken && p.baseToken.address) || "";
    if (!addr || SKIP_MINTS.has(addr.toLowerCase())) continue;
    const liq = num(p.liquidity && p.liquidity.usd);
    const prev = map.get(addr);
    if (!prev || liq > num(prev.liquidity && prev.liquidity.usd)) map.set(addr, p);
  }
  return [...map.values()];
}

function fromDexPair(p) {
  const tx = p.txns || {};
  const vol = p.volume || {};
  const ch = p.priceChange || {};
  const info = p.info || {};
  const socials = (info.socials || []).map((s) => ({
    type: (s.type || s.platform || "link").toLowerCase(),
    url: s.url || socialUrl(s.platform || s.type, s.handle),
  })).filter((s) => s.url);
  for (const w of info.websites || []) {
    if (w && w.url) socials.push({ type: "website", url: w.url });
  }
  return {
    address: p.baseToken.address,
    chain: "solana",
    pairAddress: p.pairAddress || "",
    name: p.baseToken.name || "",
    symbol: p.baseToken.symbol || "",
    priceUsd: num(p.priceUsd),
    mcap: num(p.marketCap),
    fdv: num(p.fdv),
    liquidity: num(p.liquidity && p.liquidity.usd),
    change5m: num(ch.m5),
    change1h: num(ch.h1),
    change6h: num(ch.h6),
    change24h: num(ch.h24),
    vol5m: num(vol.m5),
    vol1h: num(vol.h1),
    vol6h: num(vol.h6),
    vol24h: num(vol.h24),
    buys5m: int(tx.m5 && tx.m5.buys),
    sells5m: int(tx.m5 && tx.m5.sells),
    buys1h: int(tx.h1 && tx.h1.buys),
    sells1h: int(tx.h1 && tx.h1.sells),
    buys24h: int(tx.h24 && tx.h24.buys),
    sells24h: int(tx.h24 && tx.h24.sells),
    createdAt: p.pairCreatedAt || 0,
    dexId: p.dexId || "",
    dexUrl: p.url || (p.pairAddress ? `https://dexscreener.com/solana/${p.pairAddress}` : ""),
    image: info.imageUrl || "",
    socials,
    sources: new Set(["dexscreener"]),
    boostAmount: (p.boosts && p.boosts.active) || 0,
  };
}

async function loadGecko() {
  const tokens = [];
  const labels = [
    ["trending", `${GT}/networks/solana/trending_pools?duration=1h`],
    ["new", `${GT}/networks/solana/new_pools`],
    ["pumpfun", `${GT}/networks/solana/dexes/pump-fun/pools`],
  ];
  const results = await Promise.allSettled(labels.map(([, url]) => fetchJson(url, {
    headers: { Accept: "application/json;version=20230203" },
  })));
  let ok = 0;
  let errMsg = "";
  results.forEach((res, i) => {
    const kind = labels[i][0];
    if (res.status !== "fulfilled") {
      errMsg = res.reason && (res.reason.status === 429 ? "rate limited" : res.reason.message) || "error";
      return;
    }
    ok += 1;
    const rows = (res.value && res.value.data) || [];
    for (const pool of rows) {
      const t = fromGtPool(pool, kind);
      if (t) tokens.push(t);
    }
  });
  if (ok === 0) setSource("gt", "err", `GeckoTerminal ${errMsg || "failed"}`);
  else if (ok < 3) setSource("gt", "warn", `GeckoTerminal · ${ok}/3 feeds (${errMsg || "partial"})`);
  else setSource("gt", "ok", `GeckoTerminal · ${tokens.length} pools`);
  return { tokens };
}

function fromGtPool(pool, kind) {
  const a = pool.attributes || {};
  const rel = pool.relationships || {};
  const baseId = (((rel.base_token || {}).data || {}).id || "").replace(/^solana_/, "");
  const quoteId = (((rel.quote_token || {}).data || {}).id || "").replace(/^solana_/, "");
  const dexId = (((rel.dex || {}).data || {}).id || "").replace(/-/g, "");
  if (!baseId || SKIP_MINTS.has(baseId.toLowerCase())) return null;
  const namePair = a.name || "";
  const parts = namePair.split(" / ");
  const symbol = (parts[0] || "").trim();
  const ch = a.price_change_percentage || {};
  const tx = a.transactions || {};
  const vol = a.volume_usd || {};
  const created = a.pool_created_at ? Date.parse(a.pool_created_at) : 0;
  return {
    address: baseId,
    chain: "solana",
    pairAddress: a.address || "",
    quoteAddress: quoteId,
    name: symbol,
    symbol,
    priceUsd: num(a.base_token_price_usd),
    mcap: num(a.market_cap_usd),
    fdv: num(a.fdv_usd),
    liquidity: num(a.reserve_in_usd),
    change5m: num(ch.m5),
    change1h: num(ch.h1),
    change6h: num(ch.h6),
    change24h: num(ch.h24),
    vol5m: num(vol.m5),
    vol1h: num(vol.h1),
    vol6h: num(vol.h6),
    vol24h: num(vol.h24),
    buys5m: int(tx.m5 && tx.m5.buys),
    sells5m: int(tx.m5 && tx.m5.sells),
    buys1h: int(tx.h1 && tx.h1.buys),
    sells1h: int(tx.h1 && tx.h1.sells),
    buys24h: int(tx.h24 && tx.h24.buys),
    sells24h: int(tx.h24 && tx.h24.sells),
    createdAt: created,
    dexId: dexId || (((rel.dex || {}).data || {}).id || ""),
    dexUrl: a.address ? `https://dexscreener.com/solana/${a.address}` : `https://dexscreener.com/solana/${baseId}`,
    image: "",
    socials: [],
    sources: new Set(["geckoterminal", kind]),
  };
}

function upsertToken(map, raw) {
  if (!raw || !raw.address) return;
  const id = raw.address;
  const prev = map.get(id);
  if (!prev) {
    raw.sources = raw.sources instanceof Set ? raw.sources : new Set(raw.sources || []);
    raw.socials = raw.socials || [];
    map.set(id, raw);
    return;
  }
  const next = Object.assign({}, prev);
  next.sources = new Set([...(prev.sources || []), ...(raw.sources || [])]);
  next.socials = mergeSocials(prev.socials, raw.socials);
  const prefer = (key, a, b) => {
    if (key === "liquidity" || key === "mcap" || key === "fdv" || key === "vol24h") return num(b) > num(a) ? b : (num(a) ? a : b);
    if (typeof a === "string" && a) return a;
    return b || a;
  };
  const keys = ["name","symbol","priceUsd","mcap","fdv","liquidity","change5m","change1h","change6h","change24h","vol5m","vol1h","vol6h","vol24h","buys5m","sells5m","buys1h","sells1h","buys24h","sells24h","createdAt","dexId","dexUrl","image","pairAddress","description","boostAmount"];
  for (const k of keys) {
    if (raw[k] == null || raw[k] === "" || raw[k] === 0) continue;
    if (next[k] == null || next[k] === "" || next[k] === 0) next[k] = raw[k];
    else if (k === "boostAmount") next[k] = Math.max(num(next[k]), num(raw[k]));
    else if (["liquidity","mcap","fdv","image","socials"].includes(k)) next[k] = prefer(k, next[k], raw[k]);
    else if (k === "name" || k === "symbol") {
      // Prefer DexScreener names when longer / not equal to symbol-only GT parse
      if (raw.sources && raw.sources.has("dexscreener") && next[k] === next.symbol && raw[k] !== raw.symbol) next[k] = raw[k];
    } else if (k === "dexId") {
      if (!next[k] || (String(raw[k]).includes("pump") && !String(next[k]).includes("pump"))) next[k] = raw[k];
    }
  }
  // Prefer dexscreener market fields when it has a real price
  if (raw.sources && raw.sources.has("dexscreener") && raw.priceUsd) {
    ["priceUsd","mcap","fdv","change5m","change1h","change6h","change24h","vol5m","vol1h","vol24h","buys5m","sells5m","buys1h","sells1h","buys24h","sells24h"].forEach((k) => {
      if (raw[k] != null) next[k] = raw[k];
    });
    if (raw.liquidity) next.liquidity = raw.liquidity;
    if (raw.image) next.image = raw.image;
    if (raw.createdAt) next.createdAt = raw.createdAt;
    if (raw.dexUrl) next.dexUrl = raw.dexUrl;
    if (raw.pairAddress) next.pairAddress = raw.pairAddress;
    if (raw.dexId) next.dexId = raw.dexId;
    if (raw.name) next.name = raw.name;
    if (raw.symbol) next.symbol = raw.symbol;
  }
  map.set(id, next);
}

/* ---------- signals ---------- */

function scoreToken(t) {
  const reasons = [];
  const flags = [];
  const parts = [];
  const ageMs = t.createdAt ? Date.now() - t.createdAt : null;
  const ageMin = ageMs != null ? ageMs / 60000 : null;
  const mcap = t.mcap || t.fdv || 0;
  const liq = t.liquidity || 0;
  const liqRatio = mcap > 0 && liq > 0 ? liq / mcap : null;
  const trades5 = t.buys5m + t.sells5m;
  const trades1h = t.buys1h + t.sells1h;
  const bp5 = trades5 > 0 ? t.buys5m / trades5 : null;
  const bp1h = trades1h > 0 ? t.buys1h / trades1h : null;
  const bp = bp5 != null && bp1h != null ? bp5 * 0.6 + bp1h * 0.4 : (bp5 ?? bp1h);
  const isPump = isPumpDex(t.dexId) || /pump$/i.test(t.address || "");

  // 1. Buy pressure 0-28
  let buyPts = 0;
  if (bp == null) {
    parts.push({ label: "Buy pressure", pts: 0, max: 28, note: "No recent trades" });
  } else {
    buyPts = clamp((bp - 0.35) / 0.65 * 28, 0, 28);
    const txt = `Buy pressure ${fmtPct(bp * 100, 0).replace("+","")} of txns (5m ${t.buys5m}/${t.sells5m} buys/sells, 1h ${t.buys1h}/${t.sells1h})`;
    reasons.push(txt);
    parts.push({ label: "Buy pressure", pts: buyPts, max: 28, note: fmtPct(bp * 100, 0) });
  }

  // 2. Volume acceleration 0-22
  let accPts = 0;
  let pace = null;
  if (t.vol5m > 0 && t.vol1h > 0) pace = (t.vol5m * 12) / t.vol1h;
  else if (t.vol1h > 0 && t.vol24h > 0) pace = (t.vol1h * 24) / t.vol24h;
  if (pace == null) {
    parts.push({ label: "Volume pace", pts: 0, max: 22, note: "Insufficient volume" });
  } else {
    accPts = clamp((pace - 0.4) / 1.6 * 22, 0, 22);
    reasons.push(`Volume pace ${pace.toFixed(2)}× (5m volume annualized to 1h vs actual 1h)`);
    parts.push({ label: "Volume pace", pts: accPts, max: 22, note: `${pace.toFixed(2)}×` });
  }

  // 3. Trend alignment 0-20
  let trendPts = 0;
  const c5 = t.change5m, c1 = t.change1h, c24 = t.change24h;
  if (c1 > 5 && c5 >= -12 && c5 <= 3) {
    trendPts = 14;
    reasons.push(`Pullback structure: 1h ${fmtPct(c1)} with 5m ${fmtPct(c5)} (not chasing a spike)`);
  } else if (c5 > 0 && c1 > 0) {
    trendPts = 12 + (c24 > 0 ? 4 : 0) + (c5 < 40 ? 2 : 0);
    trendPts = Math.min(20, trendPts);
    reasons.push(`Aligned upside: 5m ${fmtPct(c5)}, 1h ${fmtPct(c1)}, 24h ${fmtPct(c24)}`);
  } else if (c1 > 0 && c5 < 0) {
    trendPts = 8;
    reasons.push(`1h still green (${fmtPct(c1)}) while 5m cooled (${fmtPct(c5)})`);
  } else if (c5 < 0 && c1 < 0) {
    trendPts = 2;
    reasons.push(`Both 5m (${fmtPct(c5)}) and 1h (${fmtPct(c1)}) are red`);
  } else {
    parts.push && null;
  }
  parts.push({ label: "Trend alignment", pts: trendPts, max: 20, note: `5m ${fmtPct(c5)} / 1h ${fmtPct(c1)}` });

  // 4. Liquidity 0-18
  let liqPts = 0;
  if (liq >= 25000 && (liqRatio == null || liqRatio >= 0.08)) liqPts = 18;
  else if (liq >= 10000 && (liqRatio == null || liqRatio >= 0.05)) liqPts = 12;
  else if (liq >= 5000) liqPts = 8;
  else if (liq >= 2000) liqPts = 4;
  else if (liq <= 0 && isPump) {
    liqPts = 8;
    reasons.push("Liquidity not fully reported (Pump.fun bonding curve) — treat size as uncertain");
  } else if (liq <= 0) {
    liqPts = 3;
    reasons.push("Liquidity not reported by the feed");
  } else {
    liqPts = 2;
  }
  if (liq > 0) reasons.push(`Liquidity ${fmtUsd(liq)}${mcap ? " vs " + fmtUsd(mcap) + " mcap/FDV" : ""}${liqRatio != null ? " (" + (liqRatio * 100).toFixed(1) + "% of cap)" : ""}`);
  parts.push({ label: "Liquidity quality", pts: liqPts, max: 18, note: liq > 0 ? fmtUsd(liq) : "n/a" });

  // 5. Age 0-12
  let agePts = 6;
  if (ageMin == null) {
    agePts = 5;
    parts.push({ label: "Age / maturity", pts: agePts, max: 12, note: "Unknown" });
  } else {
    if (ageMin < 5) agePts = 0;
    else if (ageMin < 15) agePts = 4;
    else if (ageMin < 360) agePts = 10;
    else if (ageMin < 2880) agePts = 12;
    else if (ageMin < 10080) agePts = 8;
    else agePts = 6;
    reasons.push(`Pair age ${fmtAge(t.createdAt)}`);
    parts.push({ label: "Age / maturity", pts: agePts, max: 12, note: fmtAge(t.createdAt) });
  }

  // Flags
  if (liq > 0 && liq < 5000) flags.push("Low liquidity (<$5k) — high slippage and rug risk");
  if (liq <= 0 && (t.mcap || t.fdv || 0) < 15000) flags.push("Low liquidity — size unreported and cap is very small");
  if (ageMin != null && ageMin < 10) flags.push("Very new token (<10 minutes)");
  if (liqRatio != null && liqRatio < 0.03 && liq > 0) flags.push("Thin liquidity vs market cap (<3%)");
  if (c5 <= -25) flags.push(`Sharp 5m dump (${fmtPct(c5)})`);
  if (c5 >= 80) flags.push(`Parabolic 5m move (${fmtPct(c5)}) — late-chase risk`);
  if (ageMin != null && ageMin < 30 && trades5 > 20 && (bp5 == null || bp5 > 0.9) && t.sells5m === 0) {
    flags.push("One-sided flow on a brand-new coin (possible bots / wash)");
  }

  // 6. X buzz bonus (0–8) — modest, so tape still dominates. Documented in README.
  let buzzPts = 0;
  const buzz = buzzForToken(t);
  if (buzz) {
    if (buzz.mentions >= 3) buzzPts += 3;
    else if (buzz.mentions >= 1) buzzPts += 1;
    if (num(buzz.velocity) >= 2) buzzPts += 3;
    if (buzz.is_new && num(buzz.engagement) >= 5) buzzPts += 2;
    buzzPts = clamp(buzzPts, 0, 8);
    const win = (state.xBuzz && state.xBuzz.window_minutes) || "?";
    reasons.push(`X buzz: ${buzz.mentions} mentions in the last ${win}m, velocity ${buzz.velocity}×${buzz.is_new ? " (new this window)" : ""} — +${buzzPts} bonus`);
  }
  parts.push({ label: "X buzz", pts: buzzPts, max: 8, note: buzz ? `${buzz.mentions} mentions` : "none in feed" });

  let score = Math.round(buyPts + accPts + trendPts + liqPts + agePts);
  if (flags.some((f) => /Low liquidity|Very new|Thin liquidity/.test(f))) score = Math.min(score, 55);
  if (flags.length >= 2) score = Math.min(score, 45);
  score = clamp(score + buzzPts, 0, 100);

  const hardRisk = flags.some((f) => /Low liquidity|Very new|Thin liquidity|One-sided flow/.test(f));
  const extended = c5 >= 80 || (c1 >= 80 && c5 > 20);
  const pullback = score >= 55 && c1 > 5 && c5 >= -15 && c5 <= 2 && (bp == null || bp >= 0.48) && !hardRisk;
  const momentum = score >= 65 && c5 > 0 && c1 > 0 && !extended && !hardRisk;
  let zone, zoneLabel, entry;
  if (hardRisk && (score < 50 || (liq > 0 && liq < 5000) || (ageMin != null && ageMin < 10))) {
    zone = "avoid";
    zoneLabel = "Avoid / high risk";
    entry = "No entry zone — hard risk flags outweigh the tape. Heuristic only.";
  } else if (extended) {
    zone = "wait";
    zoneLabel = "Wait for pullback";
    entry = `Extended short-term move. Wait for a pullback toward ${fmtPrice(t.priceUsd * 0.85)}–${fmtPrice(t.priceUsd * 0.92)} rather than chasing.`;
  } else if (pullback) {
    zone = "buy";
    zoneLabel = "Pullback buy zone";
    entry = `1h trend is up while 5m cooled. A heuristic scale-in zone is near ${fmtPrice(t.priceUsd)} (tighter if it dips toward ${fmtPrice(t.priceUsd * 0.95)}).`;
  } else if (momentum) {
    zone = "buy";
    zoneLabel = "Momentum buy zone";
    entry = `Aligned buy pressure and trend, not flagged as parabolic. Heuristic entry near ${fmtPrice(t.priceUsd)} only with tight invalidation — do not treat this as a guarantee.`;
  } else if (score >= 50) {
    zone = "wait";
    zoneLabel = "Watch / wait";
    entry = "Mixed tape. No clean entry zone from these rules — wait for either a calmer pullback or clearer buy pressure.";
  } else if (score < 30 || flags.length) {
    zone = score < 30 || flags.length >= 2 ? "avoid" : "caution";
    zoneLabel = zone === "avoid" ? "Avoid / high risk" : "Caution";
    entry = "Score or flags argue against a long entry from these rules.";
  } else {
    zone = "caution";
    zoneLabel = "Caution";
    entry = "Weak or incomplete data. No suggested entry.";
  }
  if (zone === "avoid" && !hardRisk && score >= 30 && flags.length < 2) {
    /* keep */
  }

  const price = t.priceUsd || 0;
  return {
    score,
    parts,
    reasons,
    flags,
    zone,
    zoneLabel,
    entry,
    tp1: price ? price * 1.5 : 0,
    tp2: price ? price * 2 : 0,
    sl: price ? price * 0.75 : 0,
    bp,
    pace,
    liqRatio,
    ageMin,
    hardRisk,
    isPump,
    progress: isPump && (t.fdv || t.mcap) ? clamp(((t.fdv || t.mcap) / GRAD_FDV) * 100, 0, 120) : null,
    buzzPts,
    buzzMentions: buzz ? buzz.mentions : 0,
  };
}

function isPumpDex(id) {
  const s = String(id || "").toLowerCase().replace(/[^a-z]/g, "");
  return s === "pumpfun" || s === "pumpswap";
}

function isBonding(t) {
  const s = String(t.dexId || "").toLowerCase().replace(/[^a-z]/g, "");
  return s === "pumpfun";
}

function buzzForToken(t) {
  const rows = (state.xBuzz && state.xBuzz.tickers) || [];
  const sym = (t.symbol || "").toUpperCase();
  const addr = t.address;
  return rows.find((r) => (r.mint && r.mint === addr) || (r.symbol && r.symbol.toUpperCase() === sym && sym)) || null;
}

function buzzMints() {
  const out = [];
  const buzz = state.xBuzz;
  if (!buzz) return out;
  for (const t of buzz.tickers || []) if (t.mint) out.push(t.mint);
  for (const L of buzz.new_launches || []) if (L.mint) out.push(L.mint);
  return unique(out);
}

function tokenForBuzz(symbol, mint) {
  if (mint && state.tokens.has(mint)) return state.tokens.get(mint);
  const sym = (symbol || "").toUpperCase();
  if (!sym) return null;
  for (const t of state.tokens.values()) {
    if ((t.symbol || "").toUpperCase() === sym) return t;
  }
  return null;
}

async function refreshXBuzz() {
  try {
    const data = await fetchJson(`./data/x-buzz.json?t=${Date.now()}`, { timeout: 12000, retries: 1 });
    if (!data || !Array.isArray(data.tickers)) throw new Error("bad x-buzz schema");
    state.xBuzz = data;
    const at = Date.parse(data.updated_at);
    const age = Number.isFinite(at) ? Date.now() - at : Infinity;
    const stale = age > XBUZZ_STALE_MS;
    const n = data.tickers.length;
    setSource("xbuzz", stale ? "warn" : "ok", stale
      ? `X Buzz stale · ${n} tickers`
      : `X Buzz · ${n} tickers`);
    if (state.tokens.size) rescoreAll();
  } catch (err) {
    setSource("xbuzz", state.xBuzz ? "warn" : "err", "X Buzz file missing or failed");
  }
}

function autoWatchlist(tokens) {
  return tokens
    .filter((t) => {
      const s = t.signal || {};
      if (s.hardRisk) return false;
      if (s.zone === "avoid") return false;
      if ((t.vol1h || 0) < 500 && (t.vol24h || 0) < 2000) return false;
      if (!t.priceUsd) return false;
      const cap = t.mcap || t.fdv || 0;
      const liq = t.liquidity || 0;
      // Auto-picks need usable size. Bonding-curve coins may omit liquidity; require a more meaningful cap + volume instead.
      if (liq < 5000 && !(s.isPump && cap >= 20000 && (t.vol1h || 0) >= 2000)) return false;
      return s.score >= 50;
    })
    .sort((a, b) => b.signal.score - a.signal.score || (b.vol1h || 0) - (a.vol1h || 0))
    .slice(0, AUTO_WATCH_N);
}

/* ---------- reddit ---------- */

async function refreshReddit() {
  const all = [];
  let ok = 0;
  let fail = 0;
  for (const sub of REDDIT_SUBS) {
    try {
      const data = await fetchJson(`${ARCTIC}?subreddit=${encodeURIComponent(sub)}&limit=20&sort=desc`, { timeout: 18000 });
      const rows = (data && data.data) || [];
      for (const p of rows) {
        if (!p || p.over_18) continue;
        const title = p.title || "";
        if (/removed by reddit|\[removed\]|\[deleted\]/i.test(title) && !(p.selftext && p.selftext !== "[removed]")) {
          if (title.includes("[ Removed by Reddit ]")) continue;
        }
        all.push({
          id: p.id,
          subreddit: p.subreddit || sub,
          title,
          author: p.author || "",
          created: (p.created_utc || 0) * 1000,
          score: p.score || 0,
          comments: p.num_comments || 0,
          permalink: p.permalink ? `https://www.reddit.com${p.permalink}` : p.url,
          tickers: extractTickers(`${title} ${p.selftext || ""}`),
          mints: extractMints(`${title} ${p.selftext || ""}`),
        });
      }
      ok += 1;
    } catch (err) {
      fail += 1;
      console.warn("reddit", sub, err);
    }
  }
  all.sort((a, b) => b.created - a.created);
  state.posts = all;
  if (ok === 0) setSource("reddit", "err", "Reddit archive failed");
  else if (fail) setSource("reddit", "warn", `Reddit · ${ok}/${REDDIT_SUBS.length} subs`);
  else setSource("reddit", "ok", `Reddit · ${all.length} posts`);
}

function extractTickers(text) {
  const set = new Set();
  TICKER_RE.lastIndex = 0;
  let m;
  while ((m = TICKER_RE.exec(text))) {
    const t = m[1].toUpperCase();
    if (t !== "USD" && t !== "SOL" && t !== "USDC" && t !== "USDT") set.add(t);
  }
  return [...set];
}
function extractMints(text) {
  const set = new Set();
  const re = new RegExp(MINT_RE.source, "g");
  let m;
  while ((m = re.exec(text))) {
    if (/pump$/.test(m[0]) || m[0].length >= 32) set.add(m[0]);
  }
  return [...set];
}

/* ---------- search ---------- */

async function runSearch(q) {
  if (!q) return;
  try {
    const data = await fetchJson(`${DEX}/latest/dex/search?q=${encodeURIComponent(q)}`);
    const pairs = pickBestPairs((data && data.pairs) || []);
    const tokens = pairs.map(fromDexPair);
    for (const t of tokens) {
      t.signal = scoreToken(t);
      upsertToken(state.tokens, t);
      const held = state.tokens.get(t.address);
      if (held) held.signal = scoreToken(held);
    }
    state.searchHits = tokens.map((t) => state.tokens.get(t.address) || t);
    state.filter = q;
    renderLists();
    if (tokens[0]) openSheet(tokens[0].address);
  } catch (err) {
    alert("Search failed. DexScreener may be rate-limited — try again in a moment.");
  }
}

/* ---------- watchlist pins ---------- */

function loadPins() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_PINS) || "[]");
    return Array.isArray(raw) ? raw.filter((x) => typeof x === "string") : [];
  } catch (_) { return []; }
}
function savePins() {
  localStorage.setItem(LS_PINS, JSON.stringify(state.pins));
}
function isPinned(addr) { return state.pins.includes(addr); }
function togglePin(addr) {
  if (!addr) return;
  if (isPinned(addr)) state.pins = state.pins.filter((x) => x !== addr);
  else state.pins = [addr, ...state.pins];
  savePins();
  renderLists();
  const sheet = document.getElementById("sheet");
  if (!sheet.hidden) openSheet(addr);
}

/* ---------- cache ---------- */

function persistCache() {
  try {
    const tokens = [...state.tokens.values()].map((t) => Object.assign({}, t, { sources: [...(t.sources || [])] }));
    localStorage.setItem(LS_CACHE, JSON.stringify({ at: Date.now(), tokens, posts: state.posts }));
  } catch (_) {}
}
function restoreCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_CACHE) || "null");
    if (!raw || !Array.isArray(raw.tokens)) return;
    const map = new Map();
    for (const t of raw.tokens) {
      t.sources = new Set(t.sources || []);
      if (!t.signal) t.signal = scoreToken(t);
      map.set(t.address, t);
    }
    state.tokens = map;
    state.posts = raw.posts || [];
    state.lastOk = raw.at || 0;
    state.fromCache = true;
    if (state.posts.length) setSource("reddit", "warn", "Reddit · cached");
    setSource("dex", "warn", "DexScreener · cached");
    setSource("gt", "warn", "GeckoTerminal · cached");
  } catch (_) {}
}

/* ---------- render ---------- */

function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".tabs [data-tab]").forEach((btn) => {
    btn.setAttribute("aria-selected", String(btn.dataset.tab === tab));
  });
  document.querySelectorAll(".panel").forEach((p) => {
    const on = p.dataset.tab === tab;
    p.classList.toggle("hidden", !on);
    p.hidden = !on;
  });
  renderLists();
  if (tab === "social") renderSocial();
  if (tab === "xbuzz") renderXBuzz();
}

function renderAll() {
  renderSources();
  renderLists();
  renderSocial();
  renderXBuzz();
}

function renderSources() {
  const el = document.getElementById("source-bar");
  el.innerHTML = Object.values(state.sources).map((s) =>
    `<span class="chip ${esc(s.status)}" title="${esc(s.detail)}"><i></i>${esc(s.detail)}</span>`
  ).join("");
}

function rescoreAll() {
  for (const t of state.tokens.values()) {
    try { t.signal = scoreToken(t); } catch (err) { console.warn("score", t.address, err); }
  }
}

function allTokens() {
  return [...state.tokens.values()].filter((t) => t && t.address);
}
function filtered(list) {
  const q = state.filter.toLowerCase();
  if (!q) return list;
  return list.filter((t) =>
    (t.symbol || "").toLowerCase().includes(q) ||
    (t.name || "").toLowerCase().includes(q) ||
    (t.address || "").toLowerCase().includes(q)
  );
}

function renderLists() {
  const tokens = allTokens();
  const trending = tokens
    .filter((t) => t.sources.has("trending") || (t.vol1h > 0 && t.sources.has("geckoterminal")))
    .sort((a, b) => (b.vol1h || b.vol24h || 0) - (a.vol1h || a.vol24h || 0));
  // If trending filter is thin, fall back to highest 1h volume overall
  const trendList = trending.length >= 5 ? trending : tokens.slice().sort((a, b) => (b.vol1h || b.vol24h || 0) - (a.vol1h || a.vol24h || 0));

  const news = tokens
    .filter((t) => t.sources.has("new") || (t.createdAt && Date.now() - t.createdAt < 6 * 3600000) || t.sources.has("profile"))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  const grad = tokens
    .filter((t) => isBonding(t) && (t.fdv || t.mcap || 0) > 0)
    .sort((a, b) => (b.fdv || b.mcap || 0) - (a.fdv || a.mcap || 0));

  document.getElementById("panel-trending").innerHTML =
    lede("Organic trending pools from GeckoTerminal (1h), enriched with DexScreener prices, flow, and socials. Boosted listings are tagged.") +
    listOrEmpty(filtered(trendList), "No trending tokens match.");

  document.getElementById("panel-new").innerHTML =
    lede("Fresh Solana pools (many still on the Pump.fun bonding curve) plus recently updated DexScreener profiles. Brand-new coins are especially risky.") +
    listOrEmpty(filtered(news), "No new launches match.");

  document.getElementById("panel-grad").innerHTML =
    lede(`Tokens still on the Pump.fun bonding curve (Dex id pumpfun), sorted by FDV. Graduation is approximated as ~${fmtUsd(GRAD_FDV)} FDV — Pump.fun’s real threshold can change, and the official API is not readable from this page (CORS).`) +
    listOrEmpty(filtered(grad), "No bonding-curve tokens in the current feeds.");

  renderWatch(tokens);
}

function renderWatch(tokens) {
  const auto = autoWatchlist(tokens);
  const pinned = state.pins.map((id) => state.tokens.get(id)).filter(Boolean);
  const pinOnly = pinned.filter((t) => !auto.some((a) => a.address === t.address));
  const q = state.filter;
  const autoF = filtered(auto);
  const pinF = filtered(pinned);

  let html = `<p class="lede">Heuristic picks are the top ${AUTO_WATCH_N} scores right now that pass liquidity / age / volume filters — <strong>not financial advice</strong>, and they will change as the tape changes. Star a coin to pin it here; pins are saved on this phone and stay even if the coin drops off the auto list.</p>`;
  html += `<div class="section-head"><h2>Pinned</h2><span class="sub">${pinned.length} saved</span></div>`;
  html += pinF.length ? `<div class="list">${pinF.map((t) => cardHtml(t, { pinnedSection: true })).join("")}</div>` :
    `<div class="empty">${q && pinned.length ? "No pins match that filter." : "No pins yet. Star any coin to keep it on this phone."}</div>`;
  html += `<div class="section-head"><h2>Heuristic picks</h2><span class="sub">live top ${auto.length}</span></div>`;
  html += autoF.length ? `<div class="list">${autoF.map((t) => cardHtml(t, { autoPick: true })).join("")}</div>` :
    `<div class="empty"><strong>No qualifying picks right now</strong>Nothing currently clears the score, liquidity, age, and volume bar. That’s intentional — the list stays empty rather than pushing weak coins.</div>`;
  if (q && state.searchHits.length && state.tab === "watch") {
    /* already covered by global filter */
  }
  document.getElementById("panel-watch").innerHTML = html;
  hookCards(document.getElementById("panel-watch"));
  hookCards(document.getElementById("panel-trending"));
  hookCards(document.getElementById("panel-new"));
  hookCards(document.getElementById("panel-grad"));
}

function lede(text) { return `<p class="lede">${text}</p>`; }

function listOrEmpty(list, empty) {
  if (!list.length) return `<div class="empty">${esc(empty)}</div>`;
  return `<div class="list">${list.map((t) => cardHtml(t)).join("")}</div>`;
}

function hookCards(root) {
  if (!root) return;
  root.querySelectorAll("[data-open]").forEach((btn) => {
    btn.addEventListener("click", () => openSheet(btn.dataset.open));
  });
  root.querySelectorAll("[data-pin]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePin(btn.dataset.pin);
    });
  });
}

function cardHtml(t, opts = {}) {
  const s = t.signal || scoreToken(t);
  const ch = t.change1h || t.change24h;
  const chClass = ch > 0 ? "up" : ch < 0 ? "down" : "";
  const buy = t.buys1h || 0, sell = t.sells1h || 0;
  const total = buy + sell;
  const buyPct = total ? (buy / total) * 100 : 50;
  const badges = [];
  badges.push(`<span class="badge ${esc(s.zone)}">${esc(s.zoneLabel)} · ${s.score}</span>`);
  if (opts.autoPick) badges.push(`<span class="badge">Pick</span>`);
  if (isPinned(t.address)) badges.push(`<span class="badge pin">Pinned</span>`);
  if (s.isPump && isBonding(t)) {
    const prog = s.progress != null ? ` · ~${Math.round(s.progress)}%` : "";
    badges.push(`<span class="badge pump">Pump.fun${prog}</span>`);
  } else if (String(t.dexId).toLowerCase().includes("pumpswap")) {
    badges.push(`<span class="badge pump">PumpSwap</span>`);
  }
  if (t.sources.has("boost") || t.boostAmount) badges.push(`<span class="badge boost">Boosted</span>`);
  const img = t.image && t.image.startsWith("http")
    ? `<img class="avatar" src="${esc(t.image)}" alt="" width="42" height="42" loading="lazy">`
    : `<div class="avatar ph">${esc((t.symbol || "?").slice(0, 3))}</div>`;
  const topReasons = [...s.flags.map((f) => `<li class="flag">${esc(f)}</li>`), ...s.reasons.slice(0, 3).map((r) => `<li>${esc(r)}</li>`)].slice(0, 4);
  return `<article class="card">
    <div class="card-top">
      ${img}
      <div class="ident">
        <div class="row">
          <span class="ticker">${esc(t.symbol || "—")}</span>
        </div>
        <div class="name">${esc(t.name && t.name !== t.symbol ? t.name : shortAddr(t.address))}</div>
        <div class="badges">${badges.join("")}</div>
      </div>
      <div class="price-col">
        <div class="price">${fmtPrice(t.priceUsd)}</div>
        <div class="chg ${chClass}">${fmtPct(t.change1h)} 1h</div>
      </div>
      <button type="button" class="star" data-pin="${esc(t.address)}" aria-pressed="${isPinned(t.address)}" aria-label="${isPinned(t.address) ? "Unpin" : "Pin"} ${esc(t.symbol || "token")}">${isPinned(t.address) ? "★" : "☆"}</button>
    </div>
    <div class="stats">
      ${stat("Mcap/FDV", fmtUsd(t.mcap || t.fdv))}
      ${stat("Liq", fmtUsd(t.liquidity))}
      ${stat("Vol 1h", fmtUsd(t.vol1h))}
      ${stat("Age", fmtAge(t.createdAt))}
      ${stat("5m", fmtPct(t.change5m))}
      ${stat("24h", fmtPct(t.change24h))}
      ${stat("Vol 24h", fmtUsd(t.vol24h))}
      ${stat("Tx 1h", `${buy} / ${sell}`)}
    </div>
    <div class="flow"><span class="pos">${buy} buys</span><div class="bar"><span style="width:${buyPct.toFixed(1)}%"></span></div><span class="neg">${sell} sells</span></div>
    <ul class="reasons">${topReasons.join("")}</ul>
    <div class="card-actions">
      ${linkBtn("DexScreener", t.dexUrl || `https://dexscreener.com/solana/${t.address}`)}
      ${s.isPump || isPumpDex(t.dexId) || /pump$/i.test(t.address) ? linkBtn("pump.fun", `https://pump.fun/coin/${t.address}`) : ""}
      ${linkBtn("FOMO", `https://fomo.family/tokens/solana/${t.address}`)}
      ${linkBtn("X search", xSearch(t.symbol))}
      <button type="button" class="more-btn" data-open="${esc(t.address)}">Rules & exits</button>
    </div>
  </article>`;
}

function stat(k, v) { return `<div class="stat"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`; }
function linkBtn(label, href) {
  if (!href) return "";
  return `<a class="link-btn" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
}
function xSearch(symbol) {
  const q = symbol ? `$${symbol}` : "";
  return `https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=live`;
}

function renderXBuzz() {
  const panel = document.getElementById("panel-xbuzz");
  if (!panel) return;
  const data = state.xBuzz;
  if (!data) {
    const err = state.sources.xbuzz && state.sources.xbuzz.status === "err";
    panel.innerHTML = `<div class="empty"><strong>${err ? "X Buzz is not available" : "Loading X Buzz…"}</strong>${err ? "The committed data/x-buzz.json file could not be loaded. A scheduled job refreshes it about every 30 minutes." : "Fetching the latest committed X snapshot."}</div>`;
    return;
  }
  const at = Date.parse(data.updated_at);
  const ageMs = Number.isFinite(at) ? Date.now() - at : Infinity;
  const stale = ageMs > XBUZZ_STALE_MS;
  const ageLabel = !Number.isFinite(at) ? "unknown time" : (ageMs < 60000 ? "just now" : ageMs < 3600000 ? `${Math.round(ageMs / 60000)}m ago` : `${(ageMs / 3600000).toFixed(1)}h ago`);
  const q = state.filter.toLowerCase();
  let tickers = data.tickers || [];
  let launches = data.new_launches || [];
  let topics = data.topics || [];
  if (q) {
    tickers = tickers.filter((t) =>
      (t.symbol || "").toLowerCase().includes(q) ||
      (t.mint || "").toLowerCase().includes(q) ||
      (t.sample_posts || []).some((p) => (p.text || "").toLowerCase().includes(q) || (p.author || "").toLowerCase().includes(q))
    );
    launches = launches.filter((L) =>
      (L.symbol || "").toLowerCase().includes(q) ||
      (L.mint || "").toLowerCase().includes(q) ||
      (L.author || "").toLowerCase().includes(q)
    );
    topics = topics.filter((tp) => (tp.phrase || "").toLowerCase().includes(q));
  }
  const ranked = tickers.slice().sort((a, b) => (b.velocity || 0) - (a.velocity || 0) || (b.mentions || 0) - (a.mentions || 0) || (b.engagement || 0) - (a.engagement || 0));

  const topicHtml = topics.length
    ? `<div class="topics">${topics.map((tp) => {
        const href = tp.sample_post_url || `https://x.com/search?q=${encodeURIComponent(tp.phrase)}&f=live`;
        return `<a class="topic-chip" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(tp.phrase)}<span class="n">${tp.mentions}</span></a>`;
      }).join("")}</div>`
    : "";

  const launchHtml = launches.length
    ? `<div class="section-head"><h2>New launches mentioned</h2><span class="sub">${launches.length}</span></div>
      <div class="list">${launches.map((L) => buzzLaunchCard(L)).join("")}</div>`
    : "";

  const tickerHtml = ranked.length
    ? `<div class="section-head"><h2>Trending tickers</h2><span class="sub">by velocity, then mentions</span></div>
      <div class="list">${ranked.map((row) => buzzTickerCard(row)).join("")}</div>`
    : `<div class="empty">No tickers in this snapshot${q ? " match that filter" : ""}.</div>`;

  panel.innerHTML = `
    <p class="lede">This is a committed snapshot of recent X/Twitter posts (not a live firehose — the browser cannot call X without keys). A job should refresh <code>data/x-buzz.json</code> about every 30 minutes. Mentions and velocity are heuristics, <strong>not financial advice</strong>.</p>
    ${stale ? `<div class="stale-banner">X Buzz is stale (last update ${esc(ageLabel)}, older than 2 hours). Treat tickers as outdated until the next commit.</div>` : ""}
    <div class="buzz-meta" style="margin-bottom:12px">
      <span>Updated ${esc(ageLabel)}</span>
      <span>Window ${esc(data.window_minutes || "—")}m</span>
      <span>${(data.tickers || []).length} tickers</span>
    </div>
    ${topicHtml}
    ${launchHtml}
    ${tickerHtml}
  `;
  hookCards(panel);
  panel.querySelectorAll("[data-lookup]").forEach((btn) => {
    btn.addEventListener("click", () => lookupBuzzMint(btn.dataset.lookup));
  });
}

function buzzLaunchCard(L) {
  const tok = tokenForBuzz(L.symbol, L.mint);
  const s = tok && (tok.signal || scoreToken(tok));
  const market = tok
    ? `<div class="stats">${stat("Price", fmtPrice(tok.priceUsd))}${stat("Liq", fmtUsd(tok.liquidity))}${stat("1h", fmtPct(tok.change1h))}${stat("Score", s ? `${s.zoneLabel} · ${s.score}` : "—")}</div>`
    : "";
  const actions = [
    L.post_url ? linkBtn("Post", L.post_url) : "",
    L.mint ? linkBtn("DexScreener", `https://dexscreener.com/solana/${L.mint}`) : "",
    L.mint ? linkBtn("pump.fun", `https://pump.fun/coin/${L.mint}`) : "",
    tok ? `<button type="button" class="more-btn" data-open="${esc(tok.address)}">Signal</button>`
        : (L.mint ? `<button type="button" class="more-btn" data-lookup="${esc(L.mint)}">Look up</button>` : ""),
  ].join("");
  return `<article class="card">
    <div class="card-top">
      <div class="ident">
        <div class="row"><span class="ticker">${esc(L.symbol ? "$" + L.symbol : "Unnamed")}</span>${L.symbol ? `<span class="badge new">Launch mention</span>` : `<span class="badge">CA only</span>`}</div>
        <div class="name">@${esc(L.author || "unknown")} · ${esc(fmtAge(Date.parse(L.created_at) || 0))}</div>
        ${L.mint ? `<div class="mint">${esc(L.mint)}</div>` : ""}
      </div>
    </div>
    ${market}
    <div class="card-actions">${actions}</div>
  </article>`;
}

function buzzTickerCard(row) {
  const tok = tokenForBuzz(row.symbol, row.mint);
  const s = tok && (tok.signal || scoreToken(tok));
  const badges = [];
  if (row.is_new) badges.push(`<span class="badge new">New</span>`);
  if (s) badges.push(`<span class="badge ${esc(s.zone)}">${esc(s.zoneLabel)} · ${s.score}</span>`);
  const posts = (row.sample_posts || []).map((sp) =>
    `<article class="post">
      <a class="title" href="${esc(sp.url)}" target="_blank" rel="noopener noreferrer">@${esc(sp.author || "unknown")}</a>
      <div class="meta"><span>${esc(fmtAge(Date.parse(sp.created_at) || 0))}</span><span>${int(sp.likes)} likes</span><span>${int(sp.reposts)} reposts</span></div>
      <div class="name">${esc(sp.text || "")}</div>
    </article>`
  ).join("");
  const market = tok
    ? `<div class="stats">${stat("Price", fmtPrice(tok.priceUsd))}${stat("Mcap/FDV", fmtUsd(tok.mcap || tok.fdv))}${stat("Liq", fmtUsd(tok.liquidity))}${stat("1h", fmtPct(tok.change1h))}</div>`
    : "";
  const actions = [
    row.symbol ? linkBtn("X search", xSearch(row.symbol)) : "",
    row.mint ? linkBtn("DexScreener", `https://dexscreener.com/solana/${row.mint}`) : "",
    tok ? `<button type="button" class="more-btn" data-open="${esc(tok.address)}">Rules & exits</button>`
        : (row.mint ? `<button type="button" class="more-btn" data-lookup="${esc(row.mint)}">Look up</button>` : ""),
  ].join("");
  return `<article class="card">
    <div class="card-top">
      <div class="ident">
        <div class="row"><span class="ticker">$${esc(row.symbol)}</span></div>
        <div class="badges">${badges.join("")}</div>
      </div>
      <div class="price-col">
        <div class="price">${tok ? fmtPrice(tok.priceUsd) : "—"}</div>
        <div class="chg">${esc((row.velocity != null ? row.velocity + "× vel" : ""))}</div>
      </div>
    </div>
    <div class="buzz-meta">
      <span>${int(row.mentions)} mentions</span>
      <span>was ${int(row.mentions_prev)}</span>
      <span>${int(row.engagement)} likes+reposts</span>
    </div>
    ${row.mint ? `<div class="mint">${esc(row.mint)}</div>` : ""}
    ${market}
    ${posts}
    <div class="card-actions">${actions}</div>
  </article>`;
}

async function lookupBuzzMint(mint) {
  if (!mint) return;
  try {
    const extra = await loadDexTokens([mint]);
    for (const t of extra) {
      upsertToken(state.tokens, t);
      const held = state.tokens.get(t.address);
      if (held) held.signal = scoreToken(held);
    }
    renderLists();
    renderXBuzz();
    if (state.tokens.get(mint)) openSheet(mint);
    else alert("DexScreener has no Solana pair for that mint yet.");
  } catch (err) {
    alert("Lookup failed. DexScreener may be rate-limited — try again in a moment.");
  }
}

function renderSocial() {
  const panel = document.getElementById("panel-social");
  if (state.tab !== "social" && panel.hidden && panel.innerHTML) {
    // still update when visible or first time; always rewrite is fine
  }
  const deep = `<div class="links-box">
    <h2>X, Telegram &amp; FOMO</h2>
    <p>Live X/Twitter and Telegram firehoses need API keys or a backend, which this static page does not use. Each token card links to a live <strong>X search for $ticker</strong> and to Telegram / X accounts when DexScreener lists them. FOMO (fomo.family) is a social trading app for pump.fun-style coins; its official API requires a login, so there is no live FOMO feed here — open a coin on FOMO from its card, or the app itself:</p>
    <ul>
      <li><a href="https://fomo.family" target="_blank" rel="noopener noreferrer">fomo.family</a> — social trading app</li>
      <li>Reddit JSON on reddit.com is blocked from browsers (no CORS, and many IPs get 403). This tab uses the public <a href="https://arctic-shift.photon-reddit.com/" target="_blank" rel="noopener noreferrer">Arctic Shift</a> archive instead (r/SatoshiStreetBets, r/CryptoMoonShots, r/memecoins, r/solana, r/pumpfun).</li>
      <li>Open the subs directly:
        ${REDDIT_SUBS.map((s) => `<a href="https://www.reddit.com/r/${s}/new/" target="_blank" rel="noopener noreferrer">r/${s}</a>`).join(" · ")}
      </li>
    </ul>
  </div>`;
  let posts = state.posts;
  const q = state.filter.toLowerCase();
  if (q) {
    posts = posts.filter((p) =>
      p.title.toLowerCase().includes(q) ||
      p.tickers.some((t) => t.toLowerCase().includes(q)) ||
      p.subreddit.toLowerCase().includes(q)
    );
  }
  const known = new Map();
  for (const t of state.tokens.values()) if (t.symbol) known.set(t.symbol.toUpperCase(), t);
  const items = posts.slice(0, 80).map((p) => {
    const ticks = p.tickers.map((tk) => {
      const hit = known.get(tk);
      if (hit) return `<button type="button" class="badge buy" data-open="${esc(hit.address)}">$${esc(tk)}</button>`;
      return `<a class="badge" href="https://www.reddit.com/search/?q=${encodeURIComponent("$" + tk)}" target="_blank" rel="noopener noreferrer">$${esc(tk)}</a>`;
    }).join("");
    return `<article class="post">
      <a class="title" href="${esc(p.permalink)}" target="_blank" rel="noopener noreferrer">${esc(p.title)}</a>
      <div class="meta"><span>r/${esc(p.subreddit)}</span><span>${esc(fmtAge(p.created))}</span><span>${p.score} up</span><span>${p.comments} cmts</span></div>
      ${ticks ? `<div class="tickers">${ticks}</div>` : ""}
    </article>`;
  }).join("");
  const list = posts.length ? `<div class="list">${items}</div>` : `<div class="empty"><strong>No posts loaded</strong>${state.sources.reddit.status === "err" ? "The Reddit archive did not respond. Use the subreddit links above." : "Nothing matched, or the feed is still loading."}</div>`;
  panel.innerHTML = deep + list;
  hookCards(panel);
}

/* ---------- sheet ---------- */

function openSheet(addr) {
  const t = state.tokens.get(addr);
  if (!t) return;
  const s = t.signal || scoreToken(t);
  const body = document.getElementById("sheet-body");
  const socials = (t.socials || []).map((x) => linkBtn(x.type || "link", x.url)).join("");
  body.innerHTML = `
    <h2 id="sheet-title">${esc(t.symbol || "Token")} <span class="name">${esc(t.name || "")}</span></h2>
    <div class="badges" style="margin:8px 0 12px">${`<span class="badge ${esc(s.zone)}">${esc(s.zoneLabel)} · score ${s.score}/100</span>`}</div>
    <p class="lede">${esc(s.entry)}</p>
    <div class="levels">
      <div class="level"><div class="k">Now</div><div class="v">${fmtPrice(t.priceUsd)}</div></div>
      <div class="level tp"><div class="k">TP1 +50%</div><div class="v">${fmtPrice(s.tp1)}</div></div>
      <div class="level tp"><div class="k">TP2 +100%</div><div class="v">${fmtPrice(s.tp2)}</div></div>
      <div class="level sl"><div class="k">Stop heuristic −25%</div><div class="v">${fmtPrice(s.sl)}</div></div>
    </div>
    <h3 style="margin:0;font-size:13px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em">Score breakdown</h3>
    <ul class="breakdown">${s.parts.map((p) => `<li>${esc(p.label)} <b>${Math.round(p.pts)}/${p.max}</b></li>`).join("")}</ul>
    <ul class="reasons">${s.flags.map((f) => `<li class="flag">${esc(f)}</li>`).join("")}${s.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    <p class="lede">Take-profit and stop levels are simple percentages from the current price, not predictions. They do not account for taxes, slippage, or rugs.</p>
    <div class="card-actions" style="margin-top:12px">
      <button type="button" class="more-btn" data-pin="${esc(t.address)}">${isPinned(t.address) ? "Unpin" : "Pin to watchlist"}</button>
      ${linkBtn("DexScreener", t.dexUrl || `https://dexscreener.com/solana/${t.address}`)}
      ${s.isPump || isPumpDex(t.dexId) || /pump$/i.test(t.address) ? linkBtn("pump.fun", `https://pump.fun/coin/${t.address}`) : ""}
      ${linkBtn("FOMO", `https://fomo.family/tokens/solana/${t.address}`)}
      ${linkBtn("X $ticker", xSearch(t.symbol))}
      ${linkBtn("Reddit search", `https://www.reddit.com/search/?q=${encodeURIComponent("$" + (t.symbol || ""))}`)}
      ${socials}
    </div>
    <p class="attr">Mint <span style="font-family:var(--mono);word-break:break-all">${esc(t.address)}</span><br>
    Market data: <a href="https://docs.dexscreener.com/api/reference" target="_blank" rel="noopener noreferrer">DexScreener</a>
    · <a href="https://www.geckoterminal.com/solana/pools" target="_blank" rel="noopener noreferrer">GeckoTerminal by CoinGecko</a></p>
  `;
  document.getElementById("sheet").hidden = false;
  document.body.style.overflow = "hidden";
  hookCards(body);
}
function closeSheet() {
  document.getElementById("sheet").hidden = true;
  document.body.style.overflow = "";
}

/* ---------- format / util ---------- */

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function num(v) {
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}
function int(v) { return Math.round(num(v)); }
function clamp(n, a, b) { return Math.min(b, Math.max(a, n)); }
function unique(arr) { return [...new Set(arr.filter(Boolean))]; }
function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
function shortAddr(a) {
  if (!a || a.length < 10) return a || "";
  return a.slice(0, 4) + "…" + a.slice(-4);
}
function fmtPrice(n) {
  n = num(n);
  if (!n) return "—";
  if (n >= 1000) return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (n >= 1) return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  if (n >= 0.01) return "$" + n.toFixed(4);
  if (n >= 0.0001) return "$" + n.toFixed(6);
  return "$" + n.toExponential(2);
}
function fmtUsd(n) {
  n = num(n);
  if (!n) return "—";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e9) return sign + "$" + (abs / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return sign + "$" + (abs / 1e3).toFixed(abs >= 10000 ? 1 : 2) + "k";
  if (abs >= 1) return sign + "$" + abs.toFixed(0);
  return sign + "$" + abs.toFixed(2);
}
function fmtPct(n, d = 1) {
  n = num(n);
  if (!n && n !== 0) return "—";
  const sign = n > 0 ? "+" : "";
  return sign + n.toFixed(d) + "%";
}
function fmtAge(ts) {
  if (!ts) return "—";
  let s = (Date.now() - ts) / 1000;
  if (s < 0) s = 0;
  if (s < 60) return Math.round(s) + "s";
  if (s < 3600) return Math.round(s / 60) + "m";
  if (s < 86400) return (s / 3600).toFixed(s < 7200 ? 1 : 0) + "h";
  return (s / 86400).toFixed(s < 172800 ? 1 : 0) + "d";
}
function socialUrl(platform, handle) {
  if (!handle) return "";
  const h = String(handle).replace(/^@/, "");
  const p = String(platform || "").toLowerCase();
  if (p.includes("twitter") || p === "x") return "https://x.com/" + h;
  if (p.includes("telegram")) return "https://t.me/" + h;
  if (p.includes("discord")) return handle.startsWith("http") ? handle : "https://discord.gg/" + h;
  return handle.startsWith("http") ? handle : "";
}
