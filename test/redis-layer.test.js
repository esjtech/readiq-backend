// Tests for the Redis layer. Run with:  npm test
// Real Redis is not needed: the memory fallback and a fake client cover the logic.
const test = require("node:test");
const assert = require("node:assert/strict");
delete process.env.REDIS_URL;

const kv = require("../lib/kv");
const ratelimit = require("../lib/ratelimit");
const cache = require("../lib/cache");
const metrics = require("../lib/metrics");
const fileStore = require("../lib/fileStore");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uniq = () => Math.random().toString(36).slice(2);

class FakeRedis {
  constructor() { this.calls = []; this.data = new Map(); this.hashes = new Map(); }
  async incr(k) { this.calls.push(["incr", k]); const n = (this.data.get(k) || 0) + 1; this.data.set(k, n); return n; }
  async expire(k, s) { this.calls.push(["expire", k, s]); return 1; }
  async set(k, v, ...a) { this.calls.push(["set", k, v, ...a]); if (a.includes("NX") && this.data.has(k)) return null; this.data.set(k, v); return "OK"; }
  async getBuffer(k) { const v = this.data.get(k); return v === undefined ? null : Buffer.from(v); }
  async del(k) { this.calls.push(["del", k]); this.data.delete(k); return 1; }
  pipeline() {
    const ops = [], self = this;
    const p = {
      hincrby(k, f, n) { ops.push(["hincrby", k, f, n]); return p; },
      expire(k, s) { ops.push(["expire", k, s]); return p; },
      async exec() { for (const o of ops) { self.calls.push(o); if (o[0] === "hincrby") { const h = self.hashes.get(o[1]) || {}; h[o[2]] = (Number(h[o[2]]) || 0) + o[3]; self.hashes.set(o[1], h); } } return ops.map(() => [null, 1]); },
    };
    return p;
  }
  async hgetall(k) { const h = this.hashes.get(k) || {}; return Object.fromEntries(Object.entries(h).map(([a, b]) => [a, String(b)])); }
}

test("memory kv: counters expire, locks are exclusive, hashes add up", async () => {
  const k = "t:" + uniq();
  assert.equal(await kv.incrWindow(k, 1), 1);
  assert.equal(await kv.incrWindow(k, 1), 2);
  await sleep(1100);
  assert.equal(await kv.incrWindow(k, 1), 1, "counter restarts after its window");

  const lock = "lock:" + uniq();
  assert.equal(await kv.setNx(lock, "1", 5000), true);
  assert.equal(await kv.setNx(lock, "1", 5000), false);
  await kv.del(lock);
  assert.equal(await kv.setNx(lock, "1", 5000), true);

  const h = "h:" + uniq();
  await kv.hincrMany(h, { a: 2, b: 1 }, 60);
  await kv.hincrMany(h, { a: 3 }, 60);
  assert.deepEqual(await kv.hgetAll(h), { a: 5, b: 1 });

  const b = "b:" + uniq();
  await kv.setBuf(b, Buffer.from([1, 2, 3]), 60);
  assert.deepEqual([...(await kv.getBuf(b))], [1, 2, 3]);
  assert.equal(await kv.getBuf("missing:" + uniq()), null);
});

test("redis kv: sends the right commands and reports connected", async () => {
  const fake = new FakeRedis();
  kv.useClient(fake);
  try {
    const k = "rl:" + uniq();
    assert.equal(await kv.incrWindow(k, 61), 1);
    assert.equal(await kv.incrWindow(k, 61), 2);
    assert.deepEqual(fake.calls.filter((c) => c[0] === "expire"), [["expire", k, 61]], "expiry set once, on the first hit");

    const lock = "lock:" + uniq();
    assert.equal(await kv.setNx(lock, "1", 2000), true);
    assert.equal(await kv.setNx(lock, "1", 2000), false);
    assert.deepEqual(fake.calls.find((c) => c[0] === "set"), ["set", lock, "1", "PX", 2000, "NX"]);

    await kv.setBuf("f", Buffer.from("pdf"), 900);
    assert.deepEqual(fake.calls.find((c) => c[0] === "set" && c[1] === "f").slice(2).slice(1), ["EX", 900]);
    assert.equal((await kv.getBuf("f")).toString(), "pdf");

    await kv.hincrMany("m", { "summary:calls": 1 }, 100);
    assert.deepEqual(await kv.hgetAll("m"), { "summary:calls": 1 });
    assert.equal(kv.status().redis, "connected");
  } finally { kv.useClient(null); }
});

test("redis kv: if Redis fails the API keeps working from memory", async () => {
  const broken = { incr: async () => { throw new Error("connection lost"); }, set: async () => { throw new Error("x"); } };
  kv.useClient(broken);
  try {
    const k = "rl:" + uniq();
    assert.equal(await kv.incrWindow(k, 60), 1);
    assert.equal(await kv.incrWindow(k, 60), 2);
    assert.equal(kv.status().redis, "error");
    assert.match(kv.status().redisError, /connection lost/);
  } finally { kv.useClient(null); }
});

function fakeRes() {
  const r = { headers: {}, statusCode: 200, body: null, listeners: {} };
  r.set = (a, b) => { if (typeof a === "object") Object.assign(r.headers, a); else r.headers[a] = b; return r; };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.on = (ev, fn) => { (r.listeners[ev] ||= []).push(fn); };
  r.emit = (ev) => (r.listeners[ev] || []).forEach((f) => f());
  return r;
}

test("rate limiter: blocks after max, counts each person separately, explains itself", async () => {
  const mw = ratelimit.userLimiter({ name: "t" + uniq(), max: 3, windowSec: 60 });
  const run = async (uid) => { const res = fakeRes(); let nexted = false; await mw({ uid }, res, () => { nexted = true; }); return { res, nexted }; };
  for (let i = 0; i < 3; i++) assert.equal((await run("u1")).nexted, true);
  const blocked = await run("u1");
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(blocked.res.body.code, "RATE_LIMITED");
  assert.match(blocked.res.body.message, /slow down/i);
  assert.equal(blocked.res.headers["Retry-After"], "60");
  assert.equal((await run("u2")).nexted, true, "another person is not affected");
});

test("one-at-a-time guard: second request waits until the first finishes", async () => {
  const mw = ratelimit.inflight("t" + uniq());
  const req = { uid: "u" + uniq() };
  const first = fakeRes(); let n1 = false;
  await mw(req, first, () => { n1 = true; });
  assert.equal(n1, true);

  const second = fakeRes(); let n2 = false;
  await mw(req, second, () => { n2 = true; });
  assert.equal(n2, false);
  assert.equal(second.body.code, "BUSY");

  first.emit("finish"); await sleep(20);
  const third = fakeRes(); let n3 = false;
  await mw(req, third, () => { n3 = true; });
  assert.equal(n3, true, "lock released once the first request finished");
});

test("cache: keys depend on content and version; big items are skipped", async () => {
  const a = cache.keyFor("summary", "m", "f", "hello");
  assert.equal(a, cache.keyFor("summary", "m", "f", "hello"));
  assert.notEqual(a, cache.keyFor("summary", "m", "p", "hello"));
  assert.notEqual(a, cache.keyFor("summary", "m", "f", "hello!"));
  assert.match(a, /^cache:summary:v1:/);

  await cache.setText("summary", a, "short summary");
  assert.equal(await cache.getText("summary", a), "short summary");
  const big = cache.keyFor("tts", "x", "y", uniq());
  await cache.setBuf("tts", big, Buffer.alloc(900_000));
  assert.equal(await cache.getBuf("tts", big), null, "audio over 800 KB is not cached");
});

test("metrics: counts calls, cache hits and errors and estimates the AI cost", async () => {
  process.env.APP_ID = "ignored"; // APP_ID is read at load time; the report uses today's key
  await metrics.record({ feature: "summary", inTok: 1_000_000, outTok: 100_000, ms: 2000 });
  await metrics.record({ feature: "summary", cached: true });
  await metrics.record({ feature: "summary", ok: false, ms: 500 });
  await metrics.record({ feature: "tts", chars: 2_000_000, ms: 800 });
  await metrics.recordHttp(200); await metrics.recordHttp(429); await metrics.recordHttp(502);
  const r = await metrics.report();
  const s = r.features.summary;
  assert.equal(s.calls, 3); assert.equal(s.cached, 1); assert.equal(s.errors, 1);
  assert.equal(s.inputTokens, 1_000_000); assert.equal(s.outputTokens, 100_000);
  assert.equal(s.estimatedCostUsd, 1.2);                       // 1M in x $0.75 + 0.1M out x $4.50 (default OpenAI model prices)
  assert.equal(r.features.tts.estimatedCostUsd, 30);           // 2M characters x $15 per 1M
  assert.equal(r.estimatedCostUsd, 31.2);
  assert.equal(r.http["2xx"], 1); assert.equal(r.http["429"], 1); assert.equal(r.http["5xx"], 1);
});

test("file store: a converted PDF can be fetched by its link and keeps its name", async () => {
  const id = await fileStore.put(Buffer.from("%PDF-test"), "notes.pdf");
  assert.equal(id.length, 48);
  const f = await fileStore.get(id);
  assert.equal(f.buffer.toString(), "%PDF-test");
  assert.equal(f.name, "notes.pdf");
  assert.equal(await fileStore.get("0".repeat(48)), null);
});
