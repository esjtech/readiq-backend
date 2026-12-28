// Tests for credits, passes, gold, Brain Duel and the OpenAI client. Run with:  npm test
// No Firestore or OpenAI needed: a fake database and a fake fetch stand in for them.
const test = require("node:test");
const assert = require("node:assert/strict");
delete process.env.REDIS_URL;

class FakeDb {
  constructor() { this.docs = new Map(); }
  ref(k) { const db = this; return { _k: k, async get() { return { exists: db.docs.has(k), data: () => JSON.parse(JSON.stringify(db.docs.get(k))) }; }, collection: (sub) => ({ doc: (id) => db.ref(`${k}/${sub}/${id}`) }) }; }
  collection(c) { return { doc: (id) => this.ref(`${c}/${id}`) }; }
  async runTransaction(fn) {
    const db = this;
    return fn({
      get: async (r) => r.get(),
      set: (r, data, opts) => db.docs.set(r._k, opts && opts.merge ? { ...(db.docs.get(r._k) || {}), ...JSON.parse(JSON.stringify(data)) } : JSON.parse(JSON.stringify(data))),
    });
  }
}
const fake = new FakeDb();
require.cache[require.resolve("../lib/firebase")] = { id: "fb", filename: "fb", loaded: true, exports: { db: fake, admin: {}, auth: {} } };

const credits = require("../lib/credits");
const duel = require("../lib/duel");
const ai = require("../lib/ai");
const kv = require("../lib/kv");

const FREE = credits.ctxFor({ tier: "FREE" }), LITE = credits.ctxFor({ tier: "LITE_YEARLY" }), PREM = credits.ctxFor({ tier: "PREMIUM" });
const day = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(new Date());
let n = 0; const uid = () => `u${++n}`;
const seed = (id, extra) => fake.docs.set(`credits/${id}`, { day: day(), used: 0, adsWatched: 0, passCount: 0, conversions: 0, usage: {}, goldSecToday: 0, duelCount: 0, duelSilver: 0, silver: 0, gold: 0, goldSec: 0, passUntil: 0, ...extra });
const doc = (id) => fake.docs.get(`credits/${id}`);
const fails = async (p, code) => assert.rejects(p, (e) => e.code === code || e.status === code || (e.message && e.code === undefined && false), `expected ${code}`);

test("quiz costs 1 credit per 20 questions, rounded up", () => {
  assert.deepEqual([5, 20, 21, 40, 41, 60].map(credits.quizCost), [1, 1, 2, 2, 3, 3]);
});

test("Free: needs a pass, the pass costs 5 credits, features inside still cost credits", async () => {
  const u = uid();
  await assert.rejects(credits.spend(u, "summary", FREE), (e) => e.code === "PASS_REQUIRED");
  const p = await credits.buyPass(u, FREE);
  assert.equal(p.charged, 5);
  assert.equal(p.balance, 5, "10 daily credits, 5 paid for the pass");
  assert.ok(p.pass.active && p.pass.until > Date.now());
  for (let i = 0; i < 5; i++) await credits.spend(u, "summary", FREE);   // 5 uses inside the pass
  await assert.rejects(credits.spend(u, "summary", FREE), (e) => e.code === "AI_LIMIT_REACHED");
  await credits.claimAdReward(u, FREE);                        // +2 silver
  await credits.spend(u, "summary", FREE);                      // 1 credit inside the pass
  assert.equal(doc(u).silver, 1);
  const again = await credits.buyPass(u, FREE);                 // already active: not charged twice
  assert.equal(again.charged, 0);
});

test("Lite spends credits directly (no pass), Premium is unmetered", async () => {
  const l = uid();
  await credits.spend(l, "quiz", LITE, { cost: credits.quizCost(45) });   // 3 credits
  assert.equal((await credits.getBalance(l, LITE)).balance, 17);
  assert.equal((await credits.buyPass(l, LITE)).charged, 0);
  const p = uid();
  await credits.spend(p, "tutor", PREM);
  assert.equal((await credits.getBalance(p, PREM)).unmetered, true);
});

test("ads: +2 silver each, 5 a day", async () => {
  const u = uid();
  for (let i = 0; i < 5; i++) await credits.claimAdReward(u, FREE);
  assert.equal(doc(u).silver, 10);
  await assert.rejects(credits.claimAdReward(u, FREE), (e) => e.code === "AD_LIMIT_REACHED");
});

test("gold pays like 5 silver, change comes back as silver, and refunds restore everything", async () => {
  const u = uid(); seed(u, { used: 10, gold: 1, passUntil: Date.now() + 3600e3 });
  const refund = await credits.spend(u, "summary", FREE);
  assert.equal(doc(u).gold, 0); assert.equal(doc(u).silver, 4);
  await refund();
  assert.equal(doc(u).gold, 1); assert.equal(doc(u).silver, 0);
});

test("daily credits are used first; wallet survives the daily reset", async () => {
  const u = uid(); seed(u, { day: "2000-01-01", used: 5, silver: 3, gold: 2, passUntil: Date.now() + 3600e3 });
  const b = await credits.getBalance(u, FREE);
  assert.equal(b.silver, 3); assert.equal(b.gold, 2); assert.equal(b.daily, 10);
  await credits.spend(u, "summary", FREE);
  assert.equal(doc(u).used, 1, "daily base goes first");
  assert.equal(doc(u).silver, 3);
});

test("gold from time in the app: server-limited, capped per day, 2 gold per 24h", async () => {
  const u = uid(); seed(u, { lastBeat: Date.now() - 60_000 });
  let r = await credits.heartbeat(u, FREE, 60);
  assert.ok(Math.abs(r.todaySeconds - 60) <= 2, "credited about a minute");
  r = await credits.heartbeat(u, FREE, 90);                    // reports 90s but only ~0s passed
  assert.ok(r.todaySeconds < 70, "can't claim time that hasn't passed");
  const c = uid(); seed(c, { lastBeat: Date.now() - 60_000, goldSecToday: 4 * 3600 - 10 });
  r = await credits.heartbeat(c, FREE, 60);
  assert.equal(r.todaySeconds, 4 * 3600, "daily cap stops it");
  const g = uid(); seed(g, { lastBeat: Date.now() - 10_000, goldSec: 12 * 3600 - 5 });
  r = await credits.heartbeat(g, FREE, 10);
  assert.equal(r.earned, 1); assert.equal(doc(g).gold, 1);
});

test("7 gold = 1 day of Premium; Lite holders are asked to wait", async () => {
  const u = uid(); seed(u, { gold: 15 });
  const out = await credits.redeemGold(u, 2);
  assert.equal(out.goldSpent, 14); assert.equal(doc(u).gold, 1);
  const user = fake.docs.get(`users/${u}`);
  assert.equal(user.subscriptionTier, "PREMIUM"); assert.equal(user.premiumPlan, "gold");
  assert.ok(Math.abs(user.premiumExpiryMs - (Date.now() + 2 * 86400e3)) < 5000);
  await assert.rejects(credits.redeemGold(u, 1), (e) => e.code === "NOT_ENOUGH_GOLD");
  const l = uid(); seed(l, { gold: 50 });
  fake.docs.set(`users/${l}`, { subscriptionTier: "LITE_YEARLY", premiumExpiryMs: Date.now() + 86400e3 });
  await assert.rejects(credits.redeemGold(l, 1), (e) => e.code === "LITE_ACTIVE");
});

const bank = Array.from({ length: 40 }, (_, i) => ({ question: `Q${i}?`, options: ["a", "b", "c", "d"], correctAnswerIndex: i % 4, explanation: "because" }));
const stubAi = () => { ai.chat = async () => JSON.stringify({ questions: bank }); };

test("Brain Duel: answers stay on the server; perfect win earns 5 silver; one result per duel", async () => {
  stubAi();
  const u = uid(); seed(u);
  const s = await duel.startDuel(u, FREE, "science");
  assert.equal(s.rounds.length, 8);
  assert.ok(!JSON.stringify(s).includes("correctAnswerIndex"), "no answers sent to the app");
  const session = JSON.parse(await kv.getText(`duel:s:${s.duelId}`));
  session.startedAt = Date.now() - 60_000; session.botAccuracy = 0;       // human-speed and a bot that always misses
  await kv.setText(`duel:s:${s.duelId}`, JSON.stringify(session), 600);
  const answers = session.picked.map((q) => ({ choice: q.correctAnswerIndex, ms: 4000 }));
  const out = await duel.finishDuel(u, FREE, s.duelId, answers);
  assert.equal(out.result, "win"); assert.equal(out.you, 8); assert.equal(out.silverEarned, 5);
  assert.equal(doc(u).silver, 5);
  assert.equal(doc(u).used, 2, "entry fee of 2 credits came out of the daily credits");
  await assert.rejects(duel.finishDuel(u, FREE, s.duelId, answers), (e) => e.code === "DUEL_EXPIRED");
});

test("Brain Duel: script-speed answers earn nothing; other people's duels are refused; daily silver cap", async () => {
  stubAi();
  const u = uid(); seed(u);
  const s = await duel.startDuel(u, FREE, "math");
  const session = JSON.parse(await kv.getText(`duel:s:${s.duelId}`));
  session.botAccuracy = 0; await kv.setText(`duel:s:${s.duelId}`, JSON.stringify(session), 600);
  await assert.rejects(duel.finishDuel("someone-else", FREE, s.duelId, []), (e) => e.code === "NOT_YOUR_DUEL");
  const fast = await duel.finishDuel(u, FREE, s.duelId, session.picked.map((q) => ({ choice: q.correctAnswerIndex, ms: 100 })));
  assert.equal(fast.silverEarned, 0); assert.ok(fast.flagged);

  const c = uid(); seed(c, { silver: 50 });
  let total = 0, capped = false;
  for (let i = 0; i < 5; i++) {
    const d = await duel.startDuel(c, FREE, "general");
    const ss = JSON.parse(await kv.getText(`duel:s:${d.duelId}`)); ss.startedAt = Date.now() - 60_000; ss.botAccuracy = 0;
    await kv.setText(`duel:s:${d.duelId}`, JSON.stringify(ss), 600);
    const r = await duel.finishDuel(c, FREE, d.duelId, ss.picked.map((q) => ({ choice: q.correctAnswerIndex, ms: 3000 })));
    total += r.silverEarned; capped = r.dailyCapReached;
  }
  assert.equal(total, 20, "capped at 20 silver a day"); assert.ok(capped);
});

test("Brain Duel: entry costs 2 credits, Premium plays free, a failed start is refunded, daily limit holds", async () => {
  stubAi();
  const u = uid(); seed(u, { used: 9, silver: 0 });                 // only 1 credit left
  await assert.rejects(duel.startDuel(u, FREE, "math"), (e) => e.code === "AI_LIMIT_REACHED");
  const p = uid();
  const s = await duel.startDuel(p, PREM, "math");
  assert.equal(s.entryCost, 0);
  const l = uid(); seed(l, { duelCount: 8 });
  await assert.rejects(duel.startDuel(l, LITE, "math"), (e) => e.code === "DUEL_LIMIT_REACHED");
  const f = uid(); seed(f);
  const orig = kv.setText;
  kv.setText = async (k, ...r) => { if (k.startsWith("duel:s:")) throw new Error("kv down"); return orig(k, ...r); };
  await assert.rejects(duel.startDuel(f, FREE, "math"));
  kv.setText = orig;
  assert.equal(doc(f).used, 0, "fee refunded when the game couldn't start"); assert.equal(doc(f).duelCount, 0);
});

test("Brain Duel falls back to built-in questions when the AI is down", async () => {
  ai.chat = async () => { throw new Error("down"); };
  const u = uid(); seed(u);
  const s = await duel.startDuel(u, FREE, "english");
  assert.equal(s.rounds.length, 8);
});

test("OpenAI client: sends system + images in OpenAI format, reads the reply, retries without an unsupported setting", async () => {
  delete require.cache[require.resolve("../lib/ai")];
  process.env.OPENAI_API_KEY = "sk-test"; process.env.AI_REASONING_EFFORT = "low";
  const real = require("../lib/ai");
  const calls = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body); calls.push({ url, body });
    if (calls.length === 1) return new Response(JSON.stringify({ error: { message: "Unsupported parameter: reasoning_effort" } }), { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "  hello  " } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  const out = await real.chat({ system: [{ type: "text", text: "SYS" }], source: "book", maxTokens: 100,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }] });
  assert.equal(out, "hello");
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /openai\.com\/v1\/chat\/completions/);
  assert.equal(calls[0].body.model, real.BOOK_MODEL, "books use the cheaper model");
  assert.equal(calls[0].body.reasoning_effort, "low"); assert.equal(calls[1].body.reasoning_effort, undefined);
  assert.equal(calls[1].body.messages[0].role, "system");
  assert.equal(calls[1].body.messages[1].content[1].image_url.url, "data:image/png;base64,AAAA");
  assert.ok(calls[1].body.max_completion_tokens > 100);
  assert.equal(real.modelFor("novel"), real.MODEL);
});

test("Premium can send Silver: 10% fee, 5 minimum, 20 a day, not to yourself, Premium only", async () => {
  const a = uid(), b = uid();
  seed(a, { silver: 100 }); seed(b, { silver: 3 });
  await assert.rejects(credits.transferSilver(a, FREE, b, 10), (e) => e.code === "PREMIUM_ONLY");
  await assert.rejects(credits.transferSilver(a, PREM, a, 10), (e) => e.code === "BAD_RECEIVER");
  await assert.rejects(credits.transferSilver(a, PREM, b, 4), (e) => e.code === "AMOUNT_TOO_SMALL");
  const r = await credits.transferSilver(a, PREM, b, 10);
  assert.deepEqual([r.sent, r.fee, r.received, r.silver, r.leftToday], [10, 1, 9, 90, 10]);
  assert.equal(doc(b).silver, 12);
  await assert.rejects(credits.transferSilver(a, PREM, b, 11), (e) => e.code === "TRANSFER_LIMIT");
  await credits.transferSilver(a, PREM, b, 10);
  await assert.rejects(credits.transferSilver(a, PREM, b, 5), (e) => e.code === "TRANSFER_LIMIT");
  const c = uid(); seed(c, { silver: 6 });
  await assert.rejects(credits.transferSilver(c, PREM, b, 8), (e) => e.code === "NOT_ENOUGH_SILVER");
});

test("Premium: Brain Duel is free and Silver buys 14 or 30 days of Premium", async () => {
  const u = uid();
  seed(u, { silver: 350 });
  fake.docs.set(`users/${u}`, { subscriptionTier: "PREMIUM", premiumExpiryMs: Date.now() + 5 * 864e5 });
  const refund = await credits.chargeDuel(u, PREM);
  assert.equal(doc(u).used, 0, "no credits taken from Premium");
  assert.equal(typeof refund, "function");
  await assert.rejects(credits.redeemSilver(u, PREM, 7), (e) => e.code === "BAD_DAYS");
  await assert.rejects(credits.redeemSilver(u, FREE, 14), (e) => e.code === "PREMIUM_ONLY");
  const a = await credits.redeemSilver(u, PREM, 14);
  assert.equal(a.silverSpent, 100); assert.equal(a.silver, 250);
  assert.ok(a.premiumExpiryMs > Date.now() + 18.9 * 864e5, "5 days left + 14 days added");
  const b = await credits.redeemSilver(u, PREM, 30);
  assert.equal(b.silverSpent, 200);
  await assert.rejects(credits.redeemSilver(u, PREM, 30), (e) => e.code === "NOT_ENOUGH_SILVER");
  assert.ok(fake.docs.get(`users/${u}`).premiumBonusMs === 44 * 864e5);
});
