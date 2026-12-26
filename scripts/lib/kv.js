// One small key-value layer used for rate limits, locks, caches, file hand-offs and metrics.
//  - With REDIS_URL set it uses Redis (shared by every instance, survives restarts).
//  - Without it (or if Redis is down) it quietly falls back to per-process memory, so the API never breaks.
let client = null;
let state = "memory";          // "redis" | "memory" | "error"
let lastError = null;

// ---------- in-process fallback ----------
const mem = new Map();         // key -> { v, exp }
const MEM_MAX_KEYS = 20000;
const MEM_MAX_BYTES = 150 * 1024 * 1024;
let memBytes = 0;

const size = (v) => (Buffer.isBuffer(v) ? v.length : typeof v === "string" ? v.length : 64);
function memGet(key) {
  const e = mem.get(key);
  if (!e) return undefined;
  if (e.exp && e.exp < Date.now()) { memBytes -= size(e.v); mem.delete(key); return undefined; }
  return e;
}
function memSet(key, v, ttlMs) {
  const old = mem.get(key); if (old) memBytes -= size(old.v);
  mem.set(key, { v, exp: ttlMs ? Date.now() + ttlMs : 0 });
  memBytes += size(v);
  while (mem.size > MEM_MAX_KEYS || memBytes > MEM_MAX_BYTES) {   // evict oldest
    const [k, e] = mem.entries().next().value; memBytes -= size(e.v); mem.delete(k);
  }
}
setInterval(() => { const now = Date.now(); for (const [k, e] of mem) if (e.exp && e.exp < now) { memBytes -= size(e.v); mem.delete(k); } }, 30_000).unref();

// ---------- Redis connection ----------
function fail(e) { state = "error"; lastError = e && e.message ? e.message : String(e); }
function useClient(c) { client = c; state = c ? "redis" : "memory"; }   // also used by tests

function init() {
  const url = process.env.REDIS_URL;
  if (!url) { console.warn("REDIS_URL not set: rate limits, cache and metrics are per-instance and reset on restart."); return; }
  try {
    const Redis = require("ioredis");
    const c = new Redis(url, { maxRetriesPerRequest: 2, connectTimeout: 5000, enableOfflineQueue: false });
    c.on("ready", () => { state = "redis"; lastError = null; console.log("Redis connected"); });
    c.on("error", (e) => { fail(e); });
    c.on("end", () => { state = "error"; });
    client = c;
    state = "redis";
  } catch (e) {
    console.error("Could not start Redis client, using memory:", e.message);
    client = null; state = "memory";
  }
}

const live = () => client && state !== "error";
function status() { return { redis: client ? (state === "redis" ? "connected" : "error") : "off", ...(lastError && state !== "redis" ? { redisError: lastError } : {}) }; }

// ---------- operations ----------
/** Adds 1 to a counter that expires after ttlSec. Returns the new count. */
async function incrWindow(key, ttlSec) {
  if (live()) {
    try { const n = await client.incr(key); if (n === 1) await client.expire(key, ttlSec); return n; } catch (e) { fail(e); }
  }
  const e = memGet(key);
  if (!e) { memSet(key, 1, ttlSec * 1000); return 1; }
  e.v += 1; return e.v;
}

/** Sets key only if it does not exist (a lock). Returns true if this caller got it. */
async function setNx(key, value, ttlMs) {
  if (live()) {
    try { return (await client.set(key, value, "PX", ttlMs, "NX")) === "OK"; } catch (e) { fail(e); }
  }
  if (memGet(key)) return false;
  memSet(key, value, ttlMs); return true;
}

async function del(key) {
  if (live()) { try { await client.del(key); return; } catch (e) { fail(e); } }
  const e = mem.get(key); if (e) { memBytes -= size(e.v); mem.delete(key); }
}

async function setBuf(key, buf, ttlSec) {
  if (live()) { try { await client.set(key, buf, "EX", ttlSec); return; } catch (e) { fail(e); } }
  memSet(key, buf, ttlSec * 1000);
}
async function getBuf(key) {
  if (live()) { try { const b = await client.getBuffer(key); return b || null; } catch (e) { fail(e); } }
  const e = memGet(key); return e ? Buffer.from(e.v) : null;
}
async function setText(key, text, ttlSec) { return setBuf(key, Buffer.from(String(text), "utf8"), ttlSec); }
async function getText(key) { const b = await getBuf(key); return b ? b.toString("utf8") : null; }

/** Adds integers to several fields of one hash, and refreshes its expiry. */
async function hincrMany(key, fields, ttlSec) {
  if (live()) {
    try {
      const p = client.pipeline();
      for (const [f, n] of Object.entries(fields)) p.hincrby(key, f, n);
      p.expire(key, ttlSec);
      await p.exec(); return;
    } catch (e) { fail(e); }
  }
  const e = memGet(key); const h = e ? e.v : {};
  for (const [f, n] of Object.entries(fields)) h[f] = (h[f] || 0) + n;
  memSet(key, h, ttlSec * 1000);
}
async function hgetAll(key) {
  if (live()) {
    try { const o = await client.hgetall(key); return Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, Number(v)])); } catch (e) { fail(e); }
  }
  const e = memGet(key); return e ? { ...e.v } : {};
}

init();
module.exports = { incrWindow, setNx, del, setBuf, getBuf, setText, getText, hincrMany, hgetAll, status, useClient };
