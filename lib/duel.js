// Brain Duel: 8 quick multiple-choice rounds against a bot. The server keeps the answers, grades the result,
// and decides the prize, so a modified app cannot award itself Silver.
const crypto = require("crypto");
const ai = require("./ai");
const kv = require("./kv");
const credits = require("./credits");
const { ApiError } = require("./errors");

const ROUNDS = 8;
const SECONDS_PER_QUESTION = 12;
const SESSION_TTL_SEC = 20 * 60;
const BANK_TTL_SEC = 3 * 86400;
const BANK_VERSION = 1;
const SUBJECTS = {
  general: "general knowledge", science: "school science (biology, chemistry, physics)", math: "school mathematics",
  english: "English language, grammar and vocabulary", history: "world history and geography", computing: "computers, the internet and technology",
};

// Used only when the AI can't be reached, so the game never shows an empty screen.
const FALLBACK = [
  ["Which planet is known as the Red Planet?", ["Venus", "Mars", "Jupiter", "Mercury"], 1, "Mars looks red because of iron oxide on its surface."],
  ["What is 12 x 12?", ["122", "124", "144", "148"], 2, "12 x 12 = 144."],
  ["Which gas do plants take in for photosynthesis?", ["Oxygen", "Nitrogen", "Carbon dioxide", "Hydrogen"], 2, "Plants use carbon dioxide and sunlight to make food."],
  ["What is the capital of Nigeria?", ["Lagos", "Abuja", "Kano", "Ibadan"], 1, "Abuja became the capital in 1991."],
  ["Which word is a noun?", ["Quickly", "Happiness", "Run", "Beautiful"], 1, "Happiness names a thing (a feeling)."],
  ["How many continents are there?", ["5", "6", "7", "8"], 2, "Africa, Antarctica, Asia, Australia, Europe, North America, South America."],
  ["What does CPU stand for?", ["Central Processing Unit", "Computer Personal Unit", "Central Program Utility", "Core Power Unit"], 0, "The CPU runs a computer's instructions."],
  ["Water boils at what temperature at sea level?", ["50 C", "90 C", "100 C", "120 C"], 2, "Water boils at 100 degrees Celsius at sea level."],
  ["Who wrote 'Things Fall Apart'?", ["Wole Soyinka", "Chinua Achebe", "Chimamanda Adichie", "Ben Okri"], 1, "Chinua Achebe published it in 1958."],
  ["What is the square root of 81?", ["7", "8", "9", "10"], 2, "9 x 9 = 81."],
  ["Which organ pumps blood around the body?", ["Liver", "Lungs", "Heart", "Kidney"], 2, "The heart pumps blood through the body."],
  ["Which is the largest ocean?", ["Atlantic", "Indian", "Arctic", "Pacific"], 3, "The Pacific covers about a third of Earth's surface."],
].map(([question, options, correctAnswerIndex, explanation]) => ({ question, options, correctAnswerIndex, explanation }));

const shuffle = (a) => { const b = a.slice(); for (let i = b.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [b[i], b[j]] = [b[j], b[i]]; } return b; };

function cleanQuestions(list) {
  return (Array.isArray(list) ? list : []).map((q) => {
    const options = Array.isArray(q.options) ? q.options.map((o) => String(o).trim()).filter(Boolean) : [];
    const idx = Number(q.correctAnswerIndex);
    return { question: String(q.question || "").trim(), options, correctAnswerIndex: idx, explanation: String(q.explanation || "").trim().slice(0, 240) };
  }).filter((q) => q.question && q.options.length === 4 && Number.isInteger(q.correctAnswerIndex) && q.correctAnswerIndex >= 0 && q.correctAnswerIndex < 4);
}

/** 40 questions per subject, written once by the AI and shared by everyone for a few days. */
async function bankFor(subject) {
  const key = `duel:bank:v${BANK_VERSION}:${subject}`;
  const hit = await kv.getText(key);
  if (hit) { try { const b = JSON.parse(hit); if (b.length >= ROUNDS) return b; } catch { /* regenerate */ } }
  try {
    const raw = await ai.chat({
      feature: "duel_bank", source: "book", json: true, maxTokens: 6000,
      system: `You write a fun quiz for students aged 16 and over. Reply with ONLY a JSON object: {"questions": [{"question": string, "options": [4 short strings], "correctAnswerIndex": 0-3, "explanation": string (one short sentence)}]}. Exactly one option is correct. Vary the position of the correct answer. No trick questions.`,
      messages: [{ role: "user", content: `Write 40 questions of mixed difficulty about ${SUBJECTS[subject]}.` }],
    });
    const bank = cleanQuestions(ai.parseJsonObject(raw).questions);
    if (bank.length >= ROUNDS) { await kv.setText(key, JSON.stringify(bank), BANK_TTL_SEC); return bank; }
  } catch (e) { console.error("duel bank failed:", e.message); }
  return FALLBACK;
}

async function startDuel(uid, ctx, subject) {
  const sub = SUBJECTS[subject] ? subject : "general";
  const refund = await credits.chargeDuel(uid, ctx);               // entry fee
  try {
  const picked = shuffle(await bankFor(sub)).slice(0, ROUNDS);
  const duelId = crypto.randomBytes(16).toString("hex");
  const botAccuracy = 0.45 + crypto.randomInt(30) / 100;           // the bot gets 45-74% right
  await kv.setText(`duel:s:${duelId}`, JSON.stringify({ uid, sub, picked, botAccuracy, startedAt: Date.now() }), SESSION_TTL_SEC);
  return {
    duelId, subject: sub, secondsPerQuestion: SECONDS_PER_QUESTION,
    bot: { name: ["Nova", "Sage", "Pixel", "Echo", "Bolt"][crypto.randomInt(5)] },
    entryCost: ctx.unmetered ? 0 : credits.DUEL_COST,
    rounds: picked.map((q, i) => ({ index: i, question: q.question, options: q.options })),   // the answers stay on the server
  };
  } catch (e) { await refund(); throw e; }
}

async function finishDuel(uid, ctx, duelId, answers) {
  if (!/^[a-f0-9]{32}$/.test(String(duelId || ""))) throw new ApiError(400, "BAD_DUEL", "That duel isn't valid.");
  const key = `duel:s:${duelId}`;
  const raw = await kv.getText(key);
  if (!raw) throw new ApiError(410, "DUEL_EXPIRED", "That duel has ended. Start a new one.");
  const s = JSON.parse(raw);
  if (s.uid !== uid) throw new ApiError(403, "NOT_YOUR_DUEL", "That duel isn't yours.");
  await kv.del(key);                                              // one result per duel

  const given = Array.isArray(answers) ? answers.slice(0, ROUNDS) : [];
  const elapsedSec = (Date.now() - s.startedAt) / 1000;
  let correct = 0, totalMs = 0, instant = 0;
  const review = s.picked.map((q, i) => {
    const a = given[i] || {};
    const choice = Number.isInteger(a.choice) ? a.choice : -1;
    const ms = Math.min(Math.max(Number(a.ms) || SECONDS_PER_QUESTION * 1000, 0), SECONDS_PER_QUESTION * 1000);
    const ok = choice === q.correctAnswerIndex;
    if (ok) correct++;
    totalMs += ms;
    if (ms < 600) instant++;
    return { index: i, correctIndex: q.correctAnswerIndex, yourIndex: choice, correct: ok, explanation: q.explanation };
  });

  // Bot: each round is a coin flip weighted by the bot's accuracy.
  let bot = 0;
  for (let i = 0; i < ROUNDS; i++) if (crypto.randomInt(1000) < s.botAccuracy * 1000) bot++;
  const result = correct > bot ? "win" : correct < bot ? "loss" : "draw";

  // Impossible speed means a script or tampering: no prize.
  const tooFast = elapsedSec < ROUNDS * 1.5 || instant >= 4;
  const award = tooFast ? await credits.awardDuel(uid, ctx, "none", false) : await credits.awardDuel(uid, ctx, result, correct === ROUNDS);
  return { success: true, result, you: correct, bot, rounds: ROUNDS, totalSeconds: Math.round(totalMs / 100) / 10, silverEarned: award.awarded,
    dailyCapReached: award.capReached, duelsLeft: award.duelsLeft, flagged: tooFast || undefined, review, wallet: { silver: award.silver, gold: award.gold, balance: award.balance } };
}

module.exports = { startDuel, finishDuel, SUBJECTS, ROUNDS, FALLBACK };
