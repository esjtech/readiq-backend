// Google Play Billing: checks a purchase token with the Google Play Developer API, then gives the plan.
// Needs a Google Cloud service account that is invited in Play Console > Users and permissions
// (with "View financial data" and "Manage orders and subscriptions"). Put its JSON key in
// GOOGLE_PLAY_SERVICE_ACCOUNT_JSON on Render. Never commit it.
const crypto = require("node:crypto");
const { PLANS, subscriptionOf } = require("./plans");

const PACKAGE = process.env.PLAY_PACKAGE_NAME || "com.esjtech.readiq";
// Product id (as created in Play Console) -> our plan key. Override with env if you name them differently.
const PRODUCTS = {
  [process.env.PLAY_PRODUCT_LITE_YEARLY || "readiq_lite_yearly"]: "lite_yearly",
  [process.env.PLAY_PRODUCT_PREMIUM_MONTHLY || "readiq_premium_monthly"]: "monthly",
  [process.env.PLAY_PRODUCT_PREMIUM_ANNUAL || "readiq_premium_annual"]: "annual",
};
const LIVE = new Set(["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "SUBSCRIPTION_STATE_CANCELED"]);

class PlayError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const b64url = (b) => Buffer.from(b).toString("base64url");
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

function makePlay({ db, fetchImpl = fetch, now = () => Date.now() }) {
  let cached = { token: null, exp: 0 };

  async function accessToken() {
    if (cached.token && cached.exp > now() + 60000) return cached.token;
    const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new PlayError(503, "PLAY_NOT_CONFIGURED", "Purchases aren't set up on the server yet.");
    const key = JSON.parse(raw);
    const iat = Math.floor(now() / 1000);
    const claim = { iss: key.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 };
    const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify(claim))}`;
    const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(key.private_key);
    const r = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(sig)}` }),
    });
    const j = await r.json();
    if (!r.ok || !j.access_token) throw new PlayError(502, "PLAY_AUTH_FAILED", "Couldn't reach Google Play. Try again shortly.");
    cached = { token: j.access_token, exp: now() + (Number(j.expires_in) || 3600) * 1000 };
    return cached.token;
  }

  async function api(path, opts = {}) {
    const t = await accessToken();
    const r = await fetchImpl(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}/${path}`,
      { ...opts, headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" } });
    const text = await r.text();
    return { ok: r.ok, status: r.status, body: text ? JSON.parse(text) : {} };
  }

  /** Verifies one subscription token and updates the person's plan. uid must be the buyer. Safe to repeat. */
  async function verify(uid, productId, token) {
    const planKey = PRODUCTS[productId];
    if (!planKey) throw new PlayError(400, "BAD_PRODUCT", "That plan isn't available.");
    if (!token || typeof token !== "string") throw new PlayError(400, "NO_TOKEN", "Missing purchase.");

    const tokenRef = db.collection("playTokens").doc(sha(token));
    const seen = await tokenRef.get();
    if (seen.exists && seen.data().uid !== uid) throw new PlayError(403, "TOKEN_OWNED", "This purchase belongs to another account.");

    const res = await api(`purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`);
    if (!res.ok) throw new PlayError(res.status === 404 || res.status === 410 ? 404 : 502, "NOT_FOUND", "Google Play couldn't confirm this purchase.");
    const sub = res.body;
    const item = (sub.lineItems || []).find((l) => l.productId === productId) || (sub.lineItems || [])[0];
    if (!item) throw new PlayError(404, "NOT_FOUND", "Google Play couldn't confirm this purchase.");

    const buyer = sub.externalAccountIdentifiers && sub.externalAccountIdentifiers.obfuscatedExternalAccountId;
    if (buyer && buyer !== uid) throw new PlayError(403, "TOKEN_OWNED", "This purchase belongs to another account.");

    const expiry = Date.parse(item.expiryTime) || 0;
    const active = LIVE.has(sub.subscriptionState) && expiry > now();
    const plan = PLANS[PRODUCTS[item.productId] || planKey];

    if (active && sub.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING") {
      const ack = await api(`purchases/subscriptions/${encodeURIComponent(item.productId)}/tokens/${encodeURIComponent(token)}:acknowledge`, { method: "POST", body: "{}" });
      if (!ack.ok) throw new PlayError(502, "ACK_FAILED", "Couldn't finish the purchase. Try again shortly.");
    }

    const userRef = db.collection("users").doc(uid);
    const u = (await userRef.get()).data() || {};
    const cur = subscriptionOf(u);
    if (active) {
      // Never shorten time that came from a code or trial; Play time wins when it is longer.
      const keep = cur.active && u.paymentProvider !== "play" && cur.tier === plan.tier ? cur.expiry : 0;
      const bonus = Number(u.premiumBonusMs || 0);          // extra days won with Silver sit on top of the paid period
      await userRef.set({ subscriptionTier: plan.tier, premiumPlan: PRODUCTS[item.productId] || planKey,
        premiumExpiryMs: Math.max(expiry + bonus, keep), paymentProvider: "play", playProductId: item.productId,
        playState: sub.subscriptionState, lastPaymentAt: now() }, { merge: true });
    } else if (u.paymentProvider === "play" && u.playProductId === item.productId) {
      // Cancelled, refunded or lapsed on Google's side: end it (only if Play was what gave the plan).
      const bonusEnd = (expiry || 0) + Number(u.premiumBonusMs || 0);
      await userRef.set({ premiumExpiryMs: bonusEnd > now() ? bonusEnd : Math.min(expiry || 0, now()), playState: sub.subscriptionState }, { merge: true });
    }
    await tokenRef.set({ uid, productId: item.productId, updatedAt: now() }, { merge: true });

    const s = subscriptionOf((await userRef.get()).data() || {});
    return { tier: s.tier, plan: s.plan, premiumExpiryMs: s.expiry, active };
  }

  /** Google's "real-time developer notification" (renewal, cancel, refund...): look up the owner and re-check. */
  async function notification(message) {
    const data = JSON.parse(Buffer.from(String(message.data || ""), "base64").toString("utf8") || "{}");
    const n = data.subscriptionNotification;
    if (!n || !n.purchaseToken) return { ignored: true };
    const seen = await db.collection("playTokens").doc(sha(n.purchaseToken)).get();
    if (!seen.exists) return { ignored: true };
    await verify(seen.data().uid, n.subscriptionId || seen.data().productId, n.purchaseToken);
    return { ok: true };
  }

  return { verify, notification, PRODUCTS };
}

module.exports = { makePlay, PlayError, PRODUCTS, sha };
