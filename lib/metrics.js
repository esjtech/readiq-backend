// Daily usage counters for the ESJ Console: calls, errors, cache hits, tokens, time, and an estimated AI cost.
const kv = require("./kv");

const APP_ID = process.env.APP_ID || "readiq";
const KEEP_SEC = 95 * 86400;
// Estimated prices in USD per 1M tokens (override with env if your model or pricing differs).
const P_IN = Number(process.env.LLM_PRICE_IN || process.env.ANTHROPIC_PRICE_IN || 0.75);
const P_OUT = Number(process.env.LLM_PRICE_OUT || process.env.ANTHROPIC_PRICE_OUT || 4.5);
const P_TTS_MCHAR = Number(process.env.TTS_PRICE_PER_MCHAR || 15);

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(new Date());
const keyOf = (day) => `m:${APP_ID}:${day || today()}`;

/** Records one feature call. Never throws. */
async function record({ feature, ok = true, cached = false, inTok = 0, outTok = 0, cacheRead = 0, cacheWrite = 0, ms = 0, chars = 0, bytes = 0 }) {
  try {
    const f = {};
    f[`${feature}:calls`] = 1;
    if (!ok) f[`${feature}:err`] = 1;
    if (cached) f[`${feature}:cached`] = 1;
    if (inTok) f[`${feature}:in`] = Math.round(inTok);
    if (outTok) f[`${feature}:out`] = Math.round(outTok);
    if (cacheRead) f[`${feature}:cr`] = Math.round(cacheRead);
    if (cacheWrite) f[`${feature}:cw`] = Math.round(cacheWrite);
    if (ms) f[`${feature}:ms`] = Math.round(ms);
    if (chars) f[`${feature}:chars`] = Math.round(chars);
    if (bytes) f[`${feature}:bytes`] = Math.round(bytes);
    await kv.hincrMany(keyOf(), f, KEEP_SEC);
  } catch (e) { /* metrics must never break a request */ }
}

/** Counts finished HTTP responses by class (2xx/4xx/5xx) and 429s. */
async function recordHttp(status) {
  try {
    const f = { [`http:${Math.floor(status / 100)}xx`]: 1 };
    if (status === 429) f["http:429"] = 1;
    await kv.hincrMany(keyOf(), f, KEEP_SEC);
  } catch (e) { /* ignore */ }
}

const llmCost = (i, o, cr, cw) => (i * P_IN + o * P_OUT + cw * P_IN * 1.25 + cr * P_IN * 0.1) / 1e6;

/** Turns the raw counters for one day into a readable report. */
async function report(day) {
  const d = day || today();
  const raw = await kv.hgetAll(keyOf(d));
  const features = {};
  let total = 0, calls = 0;
  for (const [k, v] of Object.entries(raw)) {
    const i = k.lastIndexOf(":"); if (i < 0) continue;
    const name = k.slice(0, i), field = k.slice(i + 1);
    if (name === "http") continue;
    (features[name] ||= {})[field] = v;
  }
  for (const [name, f] of Object.entries(features)) {
    const o = {
      calls: f.calls || 0, errors: f.err || 0, cached: f.cached || 0,
      inputTokens: f.in || 0, outputTokens: f.out || 0, cacheReadTokens: f.cr || 0, cacheWriteTokens: f.cw || 0,
      avgMs: f.calls ? Math.round((f.ms || 0) / f.calls) : 0,
    };
    let cost = 0;
    if (o.inputTokens || o.outputTokens || o.cacheReadTokens || o.cacheWriteTokens) cost = llmCost(o.inputTokens, o.outputTokens, o.cacheReadTokens, o.cacheWriteTokens);
    if (f.chars) { o.chars = f.chars; cost += (f.chars / 1e6) * P_TTS_MCHAR; }
    if (f.bytes) o.audioBytes = f.bytes;
    o.estimatedCostUsd = Math.round(cost * 10000) / 10000;
    features[name] = o; total += cost; calls += o.calls;
  }
  const http = {};
  for (const [k, v] of Object.entries(raw)) if (k.startsWith("http:")) http[k.slice(5)] = v;
  return { appId: APP_ID, day: d, calls, estimatedCostUsd: Math.round(total * 10000) / 10000, features, http, ...kv.status() };
}

module.exports = { record, recordHttp, report, today };
