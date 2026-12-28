// ReadIQ credits.
//
//   Daily base   Free 10, Lite 20 (resets at midnight Lagos time).
//   Silver       Earned from rewarded ads (+2 each, 5 a day) and Brain Duel wins. Never expires.
//   Gold         Earned from time spent in the app (2 gold per 24 hours, with a daily cap). Never expires.
//                1 Gold pays like 5 Silver, and 7 Gold can be turned into 1 day of Premium.
//   Pass         Free users need a 1-hour pass (costs 5 credits) before using a metered feature.
//                Lite has no pass. Premium is unmetered.
//   Cost         1 credit per use of a feature; a quiz costs 1 credit for each 20 questions (rounded up).
//
// Spend order: daily base first, then Silver, then Gold (any change from a Gold is returned as Silver).
const { db } = require("./firebase");
const { ApiError } = require("./errors");
const { nextExpiry } = require("./plans");

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== undefined && v !== "" ? Number(v) : d);

const FREE_DAILY = num(process.env.FREE_DAILY_CREDITS, 10);
const LITE_DAILY = num(process.env.LITE_DAILY_CREDITS, 20);
const AD_REWARD = num(process.env.AD_REWARD_SILVER, 2);
const MAX_ADS = num(process.env.MAX_REWARDED_ADS_PER_DAY, 5);

const PASS_COST = num(process.env.PASS_COST_CREDITS, 5);
const PASS_MS = num(process.env.PASS_MINUTES, 60) * 60 * 1000;
const MAX_PASSES = num(process.env.MAX_PASSES_PER_DAY, 6);

const GOLD_VALUE = num(process.env.GOLD_VALUE_SILVER, 5);                         // 1 gold = 5 silver
const GOLD_SECONDS = num(process.env.GOLD_SECONDS_PER_GOLD, 12 * 3600);           // 24h in app = 2 gold
const GOLD_DAILY_CAP_SEC = num(process.env.GOLD_DAILY_CAP_SECONDS, 4 * 3600);     // counted per day
const GOLD_PER_PREMIUM_DAY = num(process.env.GOLD_PER_PREMIUM_DAY, 7);

const MAX_DUELS = num(process.env.MAX_DUELS_PER_DAY, 8);
const MAX_DUEL_SILVER = num(process.env.MAX_DUEL_SILVER_PER_DAY, 20);
const DUEL_COST = num(process.env.DUEL_COST_CREDITS, 2);                       // entry fee (Premium plays free)
const DUEL_PRIZE = { win: num(process.env.DUEL_PRIZE_WIN, 4), perfect: num(process.env.DUEL_PRIZE_PERFECT, 5), draw: num(process.env.DUEL_PRIZE_DRAW, 2), loss: num(process.env.DUEL_PRIZE_LOSS, 0) };

// Online document conversions have their own daily limit (they cost real money per file).
const CONVERT_FREE = num(process.env.FREE_DAILY_CONVERSIONS, 5);
const CONVERT_PREMIUM = num(process.env.PREMIUM_DAILY_CONVERSIONS, 30);

const COST = { summary: 1, quiz: 1, tutor: 1, notes: 1, voice: 1, transcribe: 1 };
const quizCost = (questionCount) => Math.max(1, Math.ceil((Number(questionCount) || 1) / 20));

/** What this person's plan means: Premium is unmetered, Free needs a pass, Lite spends credits directly. */
function ctxFor(sub) {
  const tier = sub.tier;
  return { tier, unmetered: tier === "PREMIUM", needsPass: tier === "FREE", base: tier === "LITE_YEARLY" ? LITE_DAILY : FREE_DAILY };
}

// The day rolls over at midnight in Nigeria.
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(new Date());

const ref = (uid) => db.collection("credits").doc(uid);
const freshDay = () => ({ day: today(), used: 0, adsWatched: 0, passCount: 0, conversions: 0, usage: {}, goldSecToday: 0, duelCount: 0, duelSilver: 0, silverSent: 0 });

/** Wallet fields (silver, gold, pass, gold timer) survive the daily reset; counters start again. */
function load(snap) {
  const d = { silver: 0, gold: 0, goldSec: 0, passUntil: 0, ...(snap.exists ? snap.data() : {}) };
  return d.day === today() ? d : { ...d, ...freshDay() };
}

const dailyLeft = (d, ctx) => Math.max(ctx.base - (d.used || 0), 0);
const spendable = (d, ctx) => dailyLeft(d, ctx) + (d.silver || 0) + (d.gold || 0) * GOLD_VALUE;
const passActive = (d) => (d.passUntil || 0) > Date.now();

function view(d, ctx) {
  const balance = spendable(d, ctx);
  return {
    balance,                                              // credits that can be spent right now
    total: ctx.base + (d.silver || 0) + (d.gold || 0) * GOLD_VALUE,
    daily: dailyLeft(d, ctx),
    silver: d.silver || 0,
    gold: d.gold || 0,
    goldProgress: Math.min((d.goldSec || 0) / GOLD_SECONDS, 0.999),
    adsRemaining: Math.max(MAX_ADS - (d.adsWatched || 0), 0),
    adReward: AD_REWARD,
    unmetered: ctx.unmetered,
    pass: { required: ctx.needsPass, active: ctx.needsPass ? passActive(d) : true, until: ctx.needsPass && passActive(d) ? d.passUntil : 0,
            cost: PASS_COST, passesLeft: Math.max(MAX_PASSES - (d.passCount || 0), 0) },
  };
}

/** Takes `cost` credits out of the wallet (mutates d). Returns a record for refunds, or null if there isn't enough. */
function debit(d, ctx, cost) {
  if (cost <= 0) return { fromDaily: 0, fromSilver: 0, goldUsed: 0, change: 0 };
  if (spendable(d, ctx) < cost) return null;
  let need = cost;
  const fromDaily = Math.min(dailyLeft(d, ctx), need);
  d.used = (d.used || 0) + fromDaily; need -= fromDaily;
  const fromSilver = Math.min(d.silver || 0, need);
  d.silver = (d.silver || 0) - fromSilver; need -= fromSilver;
  let goldUsed = 0, change = 0;
  if (need > 0) {
    goldUsed = Math.ceil(need / GOLD_VALUE);
    d.gold -= goldUsed;
    change = goldUsed * GOLD_VALUE - need;
    d.silver += change;
  }
  return { fromDaily, fromSilver, goldUsed, change };
}

function undo(d, rec) {
  d.used = Math.max((d.used || 0) - rec.fromDaily, 0);
  d.silver = Math.max((d.silver || 0) - rec.change, 0) + rec.fromSilver;
  d.gold = (d.gold || 0) + rec.goldUsed;
}

const NEEDS_PASS = () => new ApiError(402, "PASS_REQUIRED",
  `You need a 1-hour pass (${PASS_COST} credits) to use this feature, or upgrade to Lite or Premium.`);
const NO_CREDITS = () => new ApiError(429, "AI_LIMIT_REACHED",
  "You're out of credits. Watch an ad, play Brain Duel or collect Gold for more, or upgrade for more access.");

async function getBalance(uid, ctx) {
  return view(load(await ref(uid).get()), ctx);
}

/** Charges one use of a feature. Returns an async refund() to call if the AI call fails. */
async function spend(uid, feature, ctx, opts = {}) {
  const cost = opts.cost != null ? opts.cost : (COST[feature] ?? 1);
  let rec = null;

  await db.runTransaction(async (t) => {
    const d = load(await t.get(ref(uid)));
    rec = null;
    if (!ctx.unmetered) {
      if (ctx.needsPass && !passActive(d)) throw NEEDS_PASS();
      rec = debit(d, ctx, cost);
      if (!rec) throw NO_CREDITS();
    }
    d.usage = { ...d.usage, [feature]: (d.usage?.[feature] || 0) + 1 };
    t.set(ref(uid), d);
  });

  return async () => {
    try {
      await db.runTransaction(async (t) => {
        const snap = await t.get(ref(uid));
        if (!snap.exists) return;
        const d = load(snap);
        if (rec) undo(d, rec);
        d.usage = { ...d.usage, [feature]: Math.max((d.usage?.[feature] || 0) - 1, 0) };
        t.set(ref(uid), d);
      });
    } catch (e) { console.error("refund failed", e.message); }
  };
}

/** Free users buy a 1-hour pass with credits. Lite and Premium don't need one. */
async function buyPass(uid, ctx) {
  return db.runTransaction(async (t) => {
    const d = load(await t.get(ref(uid)));
    if (!ctx.needsPass) return { charged: 0, ...view(d, ctx) };
    if (passActive(d)) return { charged: 0, ...view(d, ctx) };
    if ((d.passCount || 0) >= MAX_PASSES) {
      throw new ApiError(429, "PASS_LIMIT_REACHED", "You've reached today's limit for 1-hour passes. Try again tomorrow or upgrade.");
    }
    if (!debit(d, ctx, PASS_COST)) throw NO_CREDITS();
    d.passCount = (d.passCount || 0) + 1;
    d.passUntil = Date.now() + PASS_MS;
    t.set(ref(uid), d);
    return { charged: PASS_COST, ...view(d, ctx) };
  });
}

/** A finished rewarded ad is worth Silver, up to MAX_ADS a day. */
async function claimAdReward(uid, ctx) {
  return db.runTransaction(async (t) => {
    const d = load(await t.get(ref(uid)));
    if ((d.adsWatched || 0) >= MAX_ADS) throw new ApiError(429, "AD_LIMIT_REACHED", "You've reached today's limit for rewarded ads.");
    d.adsWatched = (d.adsWatched || 0) + 1;
    d.silver = (d.silver || 0) + AD_REWARD;
    t.set(ref(uid), d);
    return view(d, ctx);
  });
}

/**
 * The app reports foreground seconds every minute or so. The server only credits what the clock allows
 * (never more than the time since the last report), caps each report, and caps the day.
 */
async function heartbeat(uid, ctx, reportedSeconds) {
  return db.runTransaction(async (t) => {
    const d = load(await t.get(ref(uid)));
    const now = Date.now();
    const sinceLast = d.lastBeat ? (now - d.lastBeat) / 1000 : 0;
    let credit = Math.min(Math.max(Number(reportedSeconds) || 0, 0), 200, sinceLast + 2);
    credit = Math.max(Math.min(credit, GOLD_DAILY_CAP_SEC - (d.goldSecToday || 0)), 0);
    d.lastBeat = now;
    d.goldSecToday = (d.goldSecToday || 0) + credit;
    d.goldSec = (d.goldSec || 0) + credit;
    let earned = 0;
    while (d.goldSec >= GOLD_SECONDS) { d.goldSec -= GOLD_SECONDS; d.gold = (d.gold || 0) + 1; earned++; }
    t.set(ref(uid), d);
    return { earned, todaySeconds: Math.round(d.goldSecToday), capSeconds: GOLD_DAILY_CAP_SEC, ...view(d, ctx) };
  });
}

/** Turns Gold into Premium days (7 Gold = 1 day). Lite subscribers are asked to wait so they don't lose their plan. */
async function redeemGold(uid, days) {
  const n = Math.floor(Number(days));
  if (!Number.isFinite(n) || n < 1 || n > 30) throw new ApiError(400, "BAD_DAYS", "Choose between 1 and 30 days.");
  const userDoc = db.collection("users").doc(uid);
  return db.runTransaction(async (t) => {
    const [cs, us] = await Promise.all([t.get(ref(uid)), t.get(userDoc)]);
    const d = load(cs);
    const u = us.exists ? us.data() : {};
    if (u.subscriptionTier === "LITE_YEARLY" && Number(u.premiumExpiryMs || 0) > Date.now()) {
      throw new ApiError(409, "LITE_ACTIVE", "You have an active Lite plan. Keep your Gold and redeem it after Lite ends, or upgrade to Premium.");
    }
    const cost = n * GOLD_PER_PREMIUM_DAY;
    if ((d.gold || 0) < cost) throw new ApiError(402, "NOT_ENOUGH_GOLD", `You need ${cost} Gold for ${n} day${n > 1 ? "s" : ""} of Premium.`);
    d.gold -= cost;
    const expiry = nextExpiry(u, "PREMIUM", n);
    t.set(userDoc, { subscriptionTier: "PREMIUM", premiumPlan: "gold", premiumExpiryMs: expiry }, { merge: true });
    t.set(ref(uid), d);
    return { days: n, goldSpent: cost, gold: d.gold, premiumExpiryMs: expiry };
  });
}

// Premium members can't spend Silver on AI credits, so it buys more Premium time instead.
const SILVER_REWARDS = { 14: Number(process.env.SILVER_FOR_14_DAYS || 100), 30: Number(process.env.SILVER_FOR_30_DAYS || 200) };

// ---- Premium members can send Silver to other people ----
const TRANSFER_MIN = Number(process.env.SILVER_TRANSFER_MIN || 5);
const TRANSFER_DAILY_MAX = Number(process.env.SILVER_TRANSFER_DAILY_MAX || 20);
const TRANSFER_FEE = Number(process.env.SILVER_TRANSFER_FEE || 0.10);      // share of the amount that is taken as a fee

/** Sends `amount` Silver from `uid` to `toUid`. The fee is taken from the amount; the receiver gets the rest. */
async function transferSilver(uid, ctx, toUid, amount) {
  const n = Math.floor(Number(amount));
  if (!ctx.unmetered) throw new ApiError(403, "PREMIUM_ONLY", "Sending Silver is for Premium members.");
  if (!toUid || toUid === uid) throw new ApiError(400, "BAD_RECEIVER", "Choose another ReadIQ user to send Silver to.");
  if (!Number.isFinite(n) || n < TRANSFER_MIN) throw new ApiError(400, "AMOUNT_TOO_SMALL", `The smallest amount you can send is ${TRANSFER_MIN} Silver.`);
  const fee = Math.ceil(n * TRANSFER_FEE);
  const received = n - fee;
  return db.runTransaction(async (t) => {
    const [ss, rs] = await Promise.all([t.get(ref(uid)), t.get(ref(toUid))]);
    const s = load(ss), r = load(rs);
    const left = Math.max(TRANSFER_DAILY_MAX - (s.silverSent || 0), 0);
    if (n > left) throw new ApiError(429, "TRANSFER_LIMIT", left > 0
      ? `You can send ${left} more Silver today.` : `You've reached today's limit of ${TRANSFER_DAILY_MAX} Silver. Try again tomorrow.`);
    if ((s.silver || 0) < n) throw new ApiError(402, "NOT_ENOUGH_SILVER", "You don't have enough Silver for that.");
    s.silver -= n; s.silverSent = (s.silverSent || 0) + n;
    r.silver = (r.silver || 0) + received;
    t.set(ref(uid), s); t.set(ref(toUid), r);
    return { sent: n, fee, received, silver: s.silver, sentToday: s.silverSent, leftToday: TRANSFER_DAILY_MAX - s.silverSent };
  });
}

async function redeemSilver(uid, ctx, days) {
  const n = Math.floor(Number(days));
  const cost = SILVER_REWARDS[n];
  if (!cost) throw new ApiError(400, "BAD_DAYS", "Choose 14 or 30 days.");
  if (!ctx.unmetered) throw new ApiError(403, "PREMIUM_ONLY", "Silver rewards are for Premium members.");
  const userDoc = db.collection("users").doc(uid);
  return db.runTransaction(async (t) => {
    const [cs, us] = await Promise.all([t.get(ref(uid)), t.get(userDoc)]);
    const d = load(cs);
    const u = us.exists ? us.data() : {};
    if ((d.silver || 0) < cost) throw new ApiError(402, "NOT_ENOUGH_SILVER", `You need ${cost} Silver for ${n} days of Premium.`);
    d.silver -= cost;
    const expiry = nextExpiry(u, "PREMIUM", n);
    // premiumBonusMs keeps these extra days when a Google Play renewal re-checks the plan.
    t.set(userDoc, { subscriptionTier: "PREMIUM", premiumExpiryMs: expiry,
      premiumBonusMs: Number(u.premiumBonusMs || 0) + n * 86400000 }, { merge: true });
    t.set(ref(uid), d);
    return { days: n, silverSpent: cost, silver: d.silver, premiumExpiryMs: expiry };
  });
}

/** Starting a Brain Duel costs DUEL_COST credits (Premium plays free). Returns an async refund() if setup fails. */
async function chargeDuel(uid, ctx) {
  let rec = null;
  await db.runTransaction(async (t) => {
    const d = load(await t.get(ref(uid)));
    rec = null;
    if ((d.duelCount || 0) >= MAX_DUELS) throw new ApiError(429, "DUEL_LIMIT_REACHED", "You've played all of today's Brain Duels. Come back tomorrow!");
    if (!ctx.unmetered) {
      rec = debit(d, ctx, DUEL_COST);
      if (!rec) throw new ApiError(429, "AI_LIMIT_REACHED", `Brain Duel costs ${DUEL_COST} credits to enter and you don't have enough. Watch an ad or collect Gold first.`);
    }
    d.duelCount = (d.duelCount || 0) + 1;
    t.set(ref(uid), d);
  });
  return async () => {
    try {
      await db.runTransaction(async (t) => {
        const d = load(await t.get(ref(uid)));
        if (rec) undo(d, rec);
        d.duelCount = Math.max((d.duelCount || 0) - 1, 0);
        t.set(ref(uid), d);
      });
    } catch (e) { console.error("refund failed", e.message); }
  };
}

/** Pays the prize for a finished duel in Silver, capped per day so it can't be farmed. */
async function awardDuel(uid, ctx, result, perfect) {
  const prize = result === "win" ? (perfect ? DUEL_PRIZE.perfect : DUEL_PRIZE.win) : DUEL_PRIZE[result] || 0;
  return awardSilverCapped(uid, ctx, prize);
}
async function awardSilverCapped(uid, ctx, silver) {
  return db.runTransaction(async (t) => {
    const d = load(await t.get(ref(uid)));
    const award = Math.max(Math.min(Math.floor(silver), MAX_DUEL_SILVER - (d.duelSilver || 0)), 0);
    d.duelSilver = (d.duelSilver || 0) + award;
    d.silver = (d.silver || 0) + award;
    t.set(ref(uid), d);
    return { awarded: award, capReached: (d.duelSilver || 0) >= MAX_DUEL_SILVER, duelsLeft: Math.max(MAX_DUELS - (d.duelCount || 0), 0), ...view(d, ctx) };
  });
}

/** Counts one document conversion against today's limit. Returns an async refund() for failures. */
async function spendConversion(uid, ctx) {
  const limit = ctx.unmetered ? CONVERT_PREMIUM : CONVERT_FREE;
  await db.runTransaction(async (t) => {
    const d = load(await t.get(ref(uid)));
    if ((d.conversions || 0) >= limit) {
      throw new ApiError(429, "CONVERT_LIMIT_REACHED",
        `You've used today's ${limit} document conversions. Try again tomorrow${ctx.unmetered ? "" : " or upgrade to Premium for more"}.`);
    }
    d.conversions = (d.conversions || 0) + 1;
    t.set(ref(uid), d);
  });
  return async () => {
    try {
      await db.runTransaction(async (t) => {
        const snap = await t.get(ref(uid));
        if (!snap.exists || snap.data().day !== today()) return;
        const d = snap.data();
        d.conversions = Math.max((d.conversions || 0) - 1, 0);
        t.set(ref(uid), d);
      });
    } catch (e) { console.error("refund failed", e.message); }
  };
}

async function usageReport(uid, ctx) {
  const d = load(await ref(uid).get());
  const features = {};
  for (const f of ["summary", "quiz", "voice", "tutor", "transcribe"]) {
    const used = d.usage?.[f] || 0;
    const remaining = Math.floor(spendable(d, ctx) / COST[f]);
    features[f] = ctx.unmetered
      ? { used, limit: -1, remaining: -1, unlimited: true }
      : { used, limit: used + remaining, remaining, unlimited: false };
  }
  return features;
}

module.exports = { redeemSilver, SILVER_REWARDS, transferSilver, TRANSFER_MIN, TRANSFER_DAILY_MAX, TRANSFER_FEE,
  COST, PASS_COST, GOLD_VALUE, GOLD_PER_PREMIUM_DAY, quizCost, ctxFor, getBalance, spend, buyPass, claimAdReward,
  heartbeat, redeemGold, chargeDuel, awardDuel, DUEL_COST, spendConversion, usageReport,
};
