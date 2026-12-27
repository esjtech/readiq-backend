// Auto-renewal with a fake database and a fake Paystack.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// lib/redis and lib/firebase are not needed here: subscriptions.js only uses errors and plans.
process.env.PAYSTACK_PLAN_LITE_YEARLY = "PLN_lite";
process.env.PAYSTACK_PLAN_MONTHLY = "PLN_month";
const { makeSubscriptions } = require(path.join("..", "lib", "subscriptions"));

class FakeDb {
  constructor() { this.docs = new Map(); }
  ref(k) {
    const db = this;
    return { async get() { return { exists: db.docs.has(k), data: () => (db.docs.has(k) ? structuredClone(db.docs.get(k)) : undefined) }; },
      async set(d, o) { db.docs.set(k, o?.merge ? { ...(db.docs.get(k) || {}), ...d } : d); } };
  }
  collection(c) {
    return { doc: (id) => this.ref(`${c}/${id}`), where: (f, _op, v) => ({ limit: () => ({ get: async () => {
      const docs = [...this.docs].filter(([k, d]) => k.startsWith(c + "/") && d[f] === v).map(([k]) => ({ ref: this.ref(k) }));
      return { docs, empty: !docs.length };
    } }) }) };
  }
  async runTransaction(f) { return f({ get: (r) => r.get(), set: (r, d, o) => r.set(d, o) }); }
}

const DAY = 864e5;
function setup(plan = { amount: 299900, interval: "annually", currency: "NGN" }) {
  const db = new FakeDb(); const disabled = [];
  const paystack = { fetchPlan: async () => plan, disableSubscription: async (c, t) => disabled.push([c, t]), manageLink: async () => "https://paystack.com/manage" };
  db.docs.set("users/u1", { subscriptionTier: "LITE_YEARLY", premiumPlan: "lite_yearly", premiumExpiryMs: Date.now() + DAY });
  return { db, disabled, subs: makeSubscriptions({ db, paystack }) };
}
const customer = { customer_code: "CUS_1" };
const pay = { uid: "u1", plan: "lite_yearly", amount: 2999, autoRenew: true, planCode: "PLN_lite", transactionReference: "R1" };
const created = { customer, plan: { plan_code: "PLN_lite" }, subscription_code: "SUB_1", email_token: "tok", next_payment_date: "2027-12-27" };
const renew = { reference: "R2", status: "success", currency: "NGN", amount: 299900, customer, plan: { plan_code: "PLN_lite" } };
const user = (db) => db.docs.get("users/u1");

test("a plan with the wrong price or interval is not used", async () => {
  assert.equal(await setup().subs.planFor("lite_yearly"), "PLN_lite");
  assert.equal(await setup({ amount: 250000, interval: "annually", currency: "NGN" }).subs.planFor("lite_yearly"), "");
  assert.equal(await setup({ amount: 299900, interval: "monthly", currency: "NGN" }).subs.planFor("lite_yearly"), "");
  assert.equal(await setup().subs.planFor("annual"), ""); // no plan code set
});

for (const order of ["charge first", "subscription first"]) {
  test(`${order}: links the account, never exposes the token`, async () => {
    const { db, subs } = setup();
    const charge = () => subs.linkFirstCharge(pay, { customer, plan: { plan_code: "PLN_lite" } });
    const create = () => subs.event("subscription.create", created);
    if (order === "charge first") { await charge(); await create(); } else { await create(); await charge(); }
    assert.equal(user(db).autoRenew.status, "active");
    assert.equal(user(db).autoRenew.nextPaymentDate, "2027-12-27");
    assert.ok(!JSON.stringify(user(db)).includes("tok"));
  });
}

test("a renewal adds a year once, even if delivered twice", async () => {
  const { db, subs } = setup();
  await subs.linkFirstCharge(pay, { customer });
  await subs.renewal(renew);
  const after = user(db).premiumExpiryMs;
  assert.ok(after > Date.now() + 366 * DAY);
  await subs.renewal(renew);
  assert.equal(user(db).premiumExpiryMs, after);
});

test("an underpaid or unknown renewal gives nothing", async () => {
  const { db, subs } = setup();
  await assert.rejects(subs.renewal(renew)); // no account linked yet: Paystack must retry
  await subs.linkFirstCharge(pay, { customer });
  const before = user(db).premiumExpiryMs;
  assert.equal(await subs.renewal({ ...renew, amount: 100 }), false);
  assert.equal(user(db).premiumExpiryMs, before);
});

test("a Lite renewal never replaces Premium", async () => {
  const { db, subs } = setup();
  await subs.linkFirstCharge(pay, { customer });
  db.docs.set("users/u1", { ...user(db), subscriptionTier: "PREMIUM", premiumExpiryMs: Date.now() + 10 * DAY });
  await subs.renewal(renew);
  assert.equal(user(db).subscriptionTier, "PREMIUM");
  assert.equal(db.docs.get("payments/R2").status, "REVIEW");
});

test("cancel stops Paystack and keeps paid access; not ready yet is reported", async () => {
  const { db, subs, disabled } = setup();
  await subs.linkFirstCharge(pay, { customer });
  await assert.rejects(subs.cancel("u1"), (e) => e.code === "SUB_NOT_READY");
  await subs.event("subscription.create", created);
  const until = user(db).premiumExpiryMs;
  assert.equal(await subs.cancel("u1"), true);
  assert.deepEqual(disabled, [["SUB_1", "tok"]]);
  assert.equal(user(db).autoRenew.status, "cancelled");
  assert.equal(user(db).premiumExpiryMs, until);
  assert.equal(await subs.cancel("u1"), false);
  await subs.linkFirstCharge(pay, { customer }); // late repeat of the first charge
  assert.equal(user(db).autoRenew.status, "cancelled");
});

test("a failed renewal charge is flagged", async () => {
  const { db, subs } = setup();
  await subs.linkFirstCharge(pay, { customer });
  await subs.event("subscription.create", created);
  await subs.event("invoice.payment_failed", { customer, subscription: { subscription_code: "SUB_1" } });
  assert.equal(user(db).autoRenew.status, "attention");
});
