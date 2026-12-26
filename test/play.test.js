// Google Play purchase checks, with a fake database and a fake Google. Run with:  npm test
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { makePlay } = require("../lib/play");

const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "svc@x.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) });

class FakeDb {
  constructor() { this.docs = new Map(); }
  collection(c) { const db = this; return { doc: (id) => { const k = `${c}/${id}`; return { async get() { return { exists: db.docs.has(k), data: () => (db.docs.has(k) ? JSON.parse(JSON.stringify(db.docs.get(k))) : undefined) }; }, async set(d, o) { db.docs.set(k, o && o.merge ? { ...(db.docs.get(k) || {}), ...d } : d); } }; } }; }
}

function setup(subOverrides = {}) {
  const db = new FakeDb(); const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(url);
    const reply = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, text: async () => JSON.stringify(body) });
    if (url.includes("oauth2.googleapis.com")) return reply({ access_token: "tok", expires_in: 3600 });
    if (url.includes(":acknowledge")) return reply({});
    return reply({ subscriptionState: "SUBSCRIPTION_STATE_ACTIVE", acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
      externalAccountIdentifiers: { obfuscatedExternalAccountId: "u1" },
      lineItems: [{ productId: "readiq_premium_monthly", expiryTime: new Date(Date.now() + 30 * 864e5).toISOString() }], ...subOverrides });
  };
  return { db, calls, play: makePlay({ db, fetchImpl }) };
}

test("a valid purchase gives Premium, is acknowledged, and repeating it is harmless", async () => {
  const { db, calls, play } = setup();
  const out = await play.verify("u1", "readiq_premium_monthly", "tokenA");
  assert.equal(out.tier, "PREMIUM"); assert.equal(out.plan, "monthly"); assert.ok(out.premiumExpiryMs > Date.now() + 29 * 864e5);
  assert.equal(calls.filter((c) => c.includes(":acknowledge")).length, 1);
  assert.equal(db.docs.get("users/u1").paymentProvider, "play");
  await play.verify("u1", "readiq_premium_monthly", "tokenA");
});

test("a purchase made by another account is refused", async () => {
  const { play } = setup({ externalAccountIdentifiers: { obfuscatedExternalAccountId: "someone-else" } });
  await assert.rejects(play.verify("u1", "readiq_premium_monthly", "tokenB"), (e) => e.code === "TOKEN_OWNED");
});

test("one token can't be reused by a second account", async () => {
  const { db, play } = setup();
  await play.verify("u1", "readiq_premium_monthly", "tokenC");
  const p2 = setup({ externalAccountIdentifiers: { obfuscatedExternalAccountId: "u2" } }).play;
  await assert.rejects(makePlay({ db, fetchImpl: async () => { throw new Error("should not call Google"); } }).verify("u2", "readiq_premium_monthly", "tokenC"), (e) => e.code === "TOKEN_OWNED");
  assert.ok(p2);
});

test("unknown product and expired subscription", async () => {
  const { db, play } = setup();
  await assert.rejects(play.verify("u1", "not_a_product", "t"), (e) => e.code === "BAD_PRODUCT");
  await play.verify("u1", "readiq_premium_monthly", "tokenD");
  const lapsed = setup({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", lineItems: [{ productId: "readiq_premium_monthly", expiryTime: new Date(Date.now() - 864e5).toISOString() }] });
  lapsed.db.docs = db.docs;
  const out = await lapsed.play.verify("u1", "readiq_premium_monthly", "tokenD");
  assert.equal(out.tier, "FREE");
});

test("a code-given plan isn't shortened by a Play purchase", async () => {
  const { db, play } = setup();
  const later = Date.now() + 200 * 864e5;
  db.docs.set("users/u1", { subscriptionTier: "PREMIUM", premiumPlan: "code", premiumExpiryMs: later });
  const out = await play.verify("u1", "readiq_premium_monthly", "tokenE");
  assert.equal(out.premiumExpiryMs, later);
});

test("renewal notification re-checks the owner's purchase", async () => {
  const { play } = setup();
  await play.verify("u1", "readiq_premium_monthly", "tokenF");
  const msg = { data: Buffer.from(JSON.stringify({ subscriptionNotification: { purchaseToken: "tokenF", subscriptionId: "readiq_premium_monthly" } })).toString("base64") };
  assert.deepEqual(await play.notification(msg), { ok: true });
  assert.deepEqual(await play.notification({ data: Buffer.from("{}").toString("base64") }), { ignored: true });
});
