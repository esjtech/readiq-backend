// Automatically renewing plans on the website (Paystack Subscriptions, card only).
// subscriptions/{customerCode}_{planCode} links a Paystack subscription to a ReadIQ account.
// That collection holds Paystack's cancel token, so only the backend may read it (Firestore denies it by default).
const { ApiError } = require("./errors");
const { PLANS, DAY_MS, subscriptionOf } = require("./plans");

const ENV = { lite_yearly: "PAYSTACK_PLAN_LITE_YEARLY", monthly: "PAYSTACK_PLAN_MONTHLY", annual: "PAYSTACK_PLAN_ANNUAL" };
const INTERVAL = { lite_yearly: "annually", monthly: "monthly", annual: "annually" };
// A little longer than the billing period, so access doesn't lapse on 31-day months or a late charge.
const RENEW_DAYS = { lite_yearly: 367, monthly: 32, annual: 367 };
const LIVE = ["active", "attention"];

const planCode = (key) => String(process.env[ENV[key]] || "").trim();
const planKeyOf = (code) => Object.keys(ENV).find((k) => code && planCode(k) === code);
const codeOf = (plan) => (typeof plan === "string" ? plan : plan?.plan_code) || "";

function makeSubscriptions({ db, paystack }) {
  const userRef = (uid) => db.collection("users").doc(uid);
  const linkRef = (key) => db.collection("subscriptions").doc(key);

  const isRenewing = (u) => LIVE.includes(u?.autoRenew?.status);

  /** Returns the Paystack plan code, or "" if automatic renewal isn't set up for this plan. */
  async function planFor(key) {
    const code = planCode(key);
    if (!code) return "";
    // Paystack charges the plan's amount, not ours: refuse a plan that doesn't match what the page shows.
    const p = await paystack.fetchPlan(code);
    if (Number(p.amount) !== Math.round(PLANS[key].amount * 100) || p.interval !== INTERVAL[key] || p.currency !== "NGN") {
      console.error(`Paystack plan ${code} must be NGN ${PLANS[key].amount}, ${INTERVAL[key]}`);
      return "";
    }
    return code;
  }

  /** Copies what the website may see (never the cancel token) onto the user. */
  async function publish(link) {
    if (!link.uid || !link.planKey) return;
    await userRef(link.uid).set({ autoRenew: {
      status: link.status || "active", plan: link.planKey, key: link.key,
      amount: link.amount || PLANS[link.planKey].amount, nextPaymentDate: link.nextPaymentDate || null,
    } }, { merge: true });
  }

  async function save(customerCode, code, patch) {
    const key = `${customerCode}_${code}`;
    const ref = linkRef(key);
    await ref.set({ ...patch, key, planKey: planKeyOf(code), updatedAt: Date.now() }, { merge: true });
    const link = (await ref.get()).data();
    await publish(link);
    return link;
  }

  /** Called after the first payment of an auto-renewing plan (webhook or verify, whichever is first). */
  async function linkFirstCharge(pay, charge) {
    const customer = charge.customer?.customer_code;
    const code = codeOf(charge.plan) || pay.planCode;
    if (!pay.autoRenew || !customer || !code) return;
    const old = (await linkRef(`${customer}_${code}`).get()).data() || {};
    // Paystack can repeat a message; a repeat must not switch a cancelled subscription back on.
    if (old.firstRef === pay.transactionReference) return;
    // A new checkout replaces an earlier cancelled subscription.
    await save(customer, code, { uid: pay.uid, firstRef: pay.transactionReference, amount: pay.amount, status: old.status === "attention" ? "attention" : "active" });
  }

  /** A later charge that Paystack made by itself. Safe to receive twice. */
  async function renewal(data) {
    const customer = data.customer?.customer_code;
    const code = codeOf(data.plan);
    const planKey = planKeyOf(code);
    if (!customer || !planKey || !data.reference) return false;
    const link = (await linkRef(`${customer}_${code}`).get()).data();
    if (!link?.uid) throw new Error(`Renewal ${data.reference} has no account yet`); // 500, so Paystack sends it again
    if (data.status !== "success" || data.currency !== "NGN" || Number(data.amount) < link.amount * 100) {
      console.error("Renewal doesn't match the plan price", data.reference);
      return false;
    }
    const payRef = db.collection("payments").doc(String(data.reference));
    await db.runTransaction(async (t) => {
      if ((await t.get(payRef)).exists) return;
      const u = (await t.get(userRef(link.uid))).data();
      const record = { uid: link.uid, plan: planKey, amount: link.amount, autoRenew: true, renewal: true,
        transactionReference: data.reference, createdAt: Date.now(), paidAt: Date.now() };
      const s = subscriptionOf(u);
      // Never create a profile for a deleted account, or replace Premium (bought elsewhere) with Lite.
      if (!u || (s.tier === "PREMIUM" && PLANS[planKey].tier !== "PREMIUM")) {
        console.error("Renewal needs a manual refund or review", data.reference);
        t.set(payRef, { ...record, status: "REVIEW" });
        return;
      }
      const base = s.active && s.tier === PLANS[planKey].tier ? s.expiry : Date.now();
      t.set(userRef(link.uid), { subscriptionTier: PLANS[planKey].tier, premiumPlan: planKey,
        premiumExpiryMs: Math.max(base, Date.now() + RENEW_DAYS[planKey] * DAY_MS), lastPaymentAt: Date.now() }, { merge: true });
      t.set(payRef, { ...record, status: "PAID" });
    });
    if ((await userRef(link.uid).get()).exists) await save(customer, code, { status: "active" });
    return true;
  }

  /** subscription.* and invoice.payment_failed webhooks. */
  async function event(name, data) {
    const customer = data.customer?.customer_code;
    const code = codeOf(data.plan);
    const sub = name.startsWith("invoice.") ? data.subscription?.subscription_code : data.subscription_code;
    if (name === "subscription.create") {
      if (!customer || !planKeyOf(code)) return;
      await save(customer, code, { code: sub, token: data.email_token, status: "active",
        nextPaymentDate: data.next_payment_date || null });
      return;
    }
    const status = { "subscription.not_renew": "cancelled", "subscription.disable": "cancelled", "invoice.payment_failed": "attention" }[name];
    if (!status || !sub) return;
    const found = await db.collection("subscriptions").where("code", "==", sub).limit(1).get();
    if (found.empty) return; // an older subscription that has since been replaced
    const ref = found.docs[0].ref;
    await ref.set({ status, updatedAt: Date.now() }, { merge: true });
    await publish((await ref.get()).data());
  }

  async function linkOf(uid) {
    const u = (await userRef(uid).get()).data();
    if (!u?.autoRenew?.key) return null;
    const link = (await linkRef(u.autoRenew.key).get()).data();
    return link && link.uid === uid ? link : null;
  }

  const notReady = () => new ApiError(409, "SUB_NOT_READY",
    "Paystack is still setting up your subscription. Try again in a few minutes, or use the cancel link in Paystack's email.");

  /** Stops future charges. Access already paid for stays. */
  async function cancel(uid) {
    const link = await linkOf(uid);
    if (!link || !LIVE.includes(link.status)) return false;
    if (!link.code || !link.token) throw notReady();
    await paystack.disableSubscription(link.code, link.token);
    await linkRef(link.key).set({ status: "cancelled", updatedAt: Date.now() }, { merge: true });
    await publish({ ...link, status: "cancelled" });
    return true;
  }

  async function manageLink(uid) {
    const link = await linkOf(uid);
    if (!link || !LIVE.includes(link.status)) throw new ApiError(404, "NO_SUBSCRIPTION", "You don't have a renewing plan.");
    if (!link.code) throw notReady();
    return paystack.manageLink(link.code);
  }

  return { planFor, linkFirstCharge, renewal, event, cancel, manageLink, isRenewing };
}

module.exports = { makeSubscriptions };
