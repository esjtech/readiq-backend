// ReadIQ API – deployed on Render. All secrets live in Render's environment variables.
const express = require("express");
const crypto = require("crypto");
const multer = require("multer");

const { admin, db, auth } = require("./lib/firebase");
const { ApiError, sendError } = require("./lib/errors");
const { PLANS, DAY_MS, subscriptionOf, nextExpiry } = require("./lib/plans");
const credits = require("./lib/credits");
const duel = require("./lib/duel");
const ai = require("./lib/ai");
const paystack = require("./lib/paystack");
const { redeemCode } = require("./lib/redeem");
const { makeSubscriptions } = require("./lib/subscriptions");
const subs = makeSubscriptions({ db, paystack });
const { buildTutorSystem } = require("./lib/tutorPrompt");
const { convertToPdf, docKind } = require("./lib/convert");
const fileStore = require("./lib/fileStore");
const kv = require("./lib/kv");
const ratelimit = require("./lib/ratelimit");
const cache = require("./lib/cache");
const metrics = require("./lib/metrics");

const app = express();
app.set("trust proxy", 1);

// Browser CORS: explicitly allow the deployed ReadIQ website origins.
// Set CORS_ORIGINS on Render to a comma-separated list, e.g.
// https://readiq.com.ng,https://www.readiq.com.ng
const allowedOrigins = new Set(String(process.env.CORS_ORIGINS || "")
  .split(",").map((v) => v.trim()).filter(Boolean));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  if (req.method === "OPTIONS") {
    if (!origin || !allowedOrigins.has(origin)) return res.sendStatus(403);
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: "5mb", verify: (req, _res, buf) => { req.rawBody = buf; } })); // rawBody is needed to check Paystack webhook signatures
app.use(ratelimit.ipLimiter({ max: Number(process.env.IP_RATE_PER_MIN || 120), windowSec: 60 }));   // shared across instances when Redis is on
app.use((req, res, next) => {                                  // count finished API responses for the console
  if (req.path.startsWith("/api") || req.path.startsWith("/webhook")) res.on("finish", () => metrics.recordHttp(res.statusCode));
  next();
});

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => sendError(res, e));
const userRef = (uid) => db.collection("users").doc(uid);
const loadUser = async (uid) => { const s = await userRef(uid).get(); return s.exists ? s.data() : {}; };
const TRIAL_DAYS = Number(process.env.TRIAL_DAYS || 7);
const publicUrl = () => (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");

// ───────────── Health + payment landing page (no auth) ─────────────
app.get("/", (_q, r) => r.json({ name: "ReadIQ API", ok: true }));
const legal = require("./lib/legal");
app.post("/play/rtdn", async (req, res) => {
  const secret = process.env.PLAY_RTDN_SECRET;
  if (!secret || req.query.key !== secret) return res.status(403).end();
  try { await require("./lib/play").makePlay({ db }).notification((req.body || {}).message || {}); } catch (e) { console.error("rtdn:", e.message); }
  res.status(204).end();           // always acknowledge so Pub/Sub doesn't retry forever
});
app.get("/privacy", (_q, r) => r.type("html").send(legal.privacy));
app.get("/delete-account", (_q, r) => r.type("html").send(legal.deletion));
app.get("/health", (_q, r) => r.json({ ok: true, ...kv.status() }));

// Early read-only metrics for the ESJ Console. Needs the ADMIN_API_KEY header; the console's own /admin API will replace it.
app.get("/internal/metrics", async (req, res) => {
  const key = process.env.ADMIN_API_KEY || "";
  const given = String(req.headers["x-admin-key"] || "");
  const ok = key.length >= 16 && given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
  if (!ok) return res.sendStatus(404);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || "")) ? String(req.query.day) : "";
  res.json(await metrics.report(day));
});
app.get("/api/payment-callback", (_q, r) =>
  r.type("html").send("<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><body style='font-family:sans-serif;text-align:center;padding:48px'><h3>Payment received</h3><p>Returning you to ReadIQ…</p>"));

// ───────────── Paystack webhook (no Firebase auth; verified by signature) ─────────────
// In the Paystack dashboard set the webhook URL to  https://<your-service>.onrender.com/webhook/paystack
// It credits a purchase even if the person closes the app before the app verifies it.
app.post("/webhook/paystack", async (req, res) => {
  try {
    if (!paystack.validSignature(req.rawBody, req.headers["x-paystack-signature"])) return res.sendStatus(401);
    const ev = req.body || {};
    if (ev.event === "charge.success" && ev.data?.reference) {
      const ref = db.collection("payments").doc(String(ev.data.reference));
      const snap = await ref.get();
      if (!snap.exists) await subs.renewal(ev.data); // a charge Paystack made by itself
      else {
        const v = { status: ev.data.status, currency: ev.data.currency, amountKobo: Number(ev.data.amount) };
        if (!paidInFull(v, snap.data())) console.error("Webhook: payment doesn't match plan price", ev.data.reference);
        else {
          await grantPayment(ref);
          await subs.linkFirstCharge(snap.data(), ev.data);
        }
      }
    } else if (ev.event && ev.data) await subs.event(ev.event, ev.data);
    res.sendStatus(200);
  } catch (e) {
    console.error("Webhook error", e.message);
    res.sendStatus(500); // Paystack will retry
  }
});

// Converted PDFs are fetched by the app with a plain GET, so the link itself is the secret (48 random hex characters, 15 minutes).
app.get(/^\/files\/([a-f0-9]{48})\.pdf$/, async (req, res) => {
  const e = await fileStore.get(req.params[0]);
  if (!e) return res.status(404).type("text").send("This link has expired.");
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${e.name}"`, "Cache-Control": "no-store" });
  res.send(e.buffer);
});

// ───────────── Auth: every /api route below needs a Firebase ID token ─────────────
app.use("/api", async (req, res, next) => {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return sendError(res, new ApiError(401, "NO_TOKEN", "Please sign in again."));
  try {
    const d = await auth.verifyIdToken(token);
    req.uid = d.uid; req.email = d.email || "";
    next();
  } catch {
    sendError(res, new ApiError(401, "BAD_TOKEN", "Your session expired. Please sign in again."));
  }
});

// Per-person limits (shared across instances with Redis) and one-at-a-time guards for slow jobs.
app.use(["/api/summarize", "/api/generate-quiz", "/api/exam", "/api/tutor", "/api/transcribe-audio", "/api/convert-doc-to-pdf"],
  ratelimit.userLimiter({ name: "ai", max: Number(process.env.AI_RATE_PER_MIN || 30), windowSec: 60 }));
app.use(["/api/duel", "/api/gold", "/api/silver", "/api/pass"], ratelimit.userLimiter({ name: "game", max: Number(process.env.GAME_RATE_PER_MIN || 40), windowSec: 60 }));
app.use("/api/tts", ratelimit.userLimiter({ name: "tts", max: Number(process.env.TTS_RATE_PER_MIN || 60), windowSec: 60 }));
app.use(["/api/transcribe-audio", "/api/convert-doc-to-pdf"], ratelimit.inflight("heavy"));

/** Charges credits for a feature, and tells us what the user holds. */
async function meter(req, feature, opts) {
  const sub = subscriptionOf(await loadUser(req.uid));
  const refund = await credits.spend(req.uid, feature, credits.ctxFor(sub), opts);
  return { sub, premium: sub.tier === "PREMIUM", refund };
}

// ───────────── AI: summarize ─────────────
app.post("/api/summarize", wrap(async (req, res) => {
  const text = ai.clip(req.body.text, 60_000).trim();
  if (text.length < 20) throw new ApiError(400, "TEXT_TOO_SHORT", "There isn't enough text to summarize.");
  const source = String(req.body.source || "");                                  // "book" = novel / book reading: uses the cheaper model
  const { premium, refund } = await meter(req, "summary");
  const ckey = cache.keyFor("summary", ai.modelFor(source), premium ? "p" : "f", text);   // same text, same answer: skip the AI call
  const hit = await cache.getText("summary", ckey);
  if (hit) { metrics.record({ feature: "summary", cached: true }); return res.json({ success: true, summary: hit }); }
  try {
    const summary = await ai.chat({
      feature: "summary", source,
      system: "You summarize study material for students. Write a one-sentence overview, then 4-8 short bullet points covering the key ideas. Plain text, no headings, no preamble.",
      messages: [{ role: "user", content: text }],
      maxTokens: premium ? 1500 : 800,
    });
    await cache.setText("summary", ckey, summary);
    res.json({ success: true, summary });
  } catch (e) { await refund(); throw e; }
}));

// ───────────── AI: quiz ─────────────
app.post("/api/generate-quiz", wrap(async (req, res) => {
  const b = req.body || {};
  const source = ai.clip(b.sourceText, 60_000).trim();
  if (source.length < 50) throw new ApiError(400, "TEXT_TOO_SHORT", "There isn't enough text to build a quiz from.");
  const count = Math.min(Math.max(parseInt(b.questionCount, 10) || 5, 1), 60);   // the app offers 5-60
  const { refund } = await meter(req, "quiz", { cost: credits.quizCost(count) });   // 1 credit per 20 questions
  const type = ["MULTIPLE_CHOICE", "TRUE_FALSE", "SHORT_ANSWER"].includes(b.questionType) ? b.questionType : "MULTIPLE_CHOICE";
  const difficulty = ["Easy", "Medium", "Hard"].includes(b.difficulty) ? b.difficulty : "Medium";
  const title = ai.clip(b.title || "AI Quiz", 120);
  const explain = b.includeExplanations !== false;

  const shape = {
    MULTIPLE_CHOICE: 'each question has "options": exactly 4 strings and "correctAnswerIndex": 0-3',
    TRUE_FALSE: 'each question has "options": ["True","False"] and "correctAnswerIndex": 0 for True or 1 for False',
    SHORT_ANSWER: 'each question has "options": [] and a "modelAnswer" string (1-2 sentences); "correctAnswerIndex": -1',
  }[type];

  // One model call writes `n` questions from `text`.
  const generate = async (n, text) => {
    const raw = await ai.chat({
      feature: "quiz", source: b.source, json: true,
      system: `You write quizzes from study material. Reply with ONLY a JSON object, no markdown: {"title": string, "questions": [{"question": string, "options": string[], "correctAnswerIndex": number, "modelAnswer": string, "explanation": string}]}. Write exactly ${n} ${difficulty.toLowerCase()} questions; ${shape}. ${explain ? 'Each "explanation" is one short sentence.' : 'Set "explanation" to "".'} Only use facts found in the material.`,
      messages: [{ role: "user", content: `Quiz title: ${title}\n\nMaterial:\n${text}` }],
      maxTokens: Math.min(600 + n * 260, 9000),
    });
    try { return ai.parseJsonObject(raw); }
    catch { throw new ApiError(502, "AI_BAD_OUTPUT", "The AI returned an unreadable quiz. Please try again."); }
  };

  try {
    let parsed;
    if (count > 30) {
      // Big quiz: two parallel calls, each on its own half of the material, so it finishes in time.
      const mid = source.indexOf("\n", Math.floor(source.length / 2));
      const cut = mid > 0 ? mid : Math.floor(source.length / 2);
      const nA = Math.ceil(count / 2);
      const [a1, a2] = await Promise.all([generate(nA, source.slice(0, cut)), generate(count - nA, source.slice(cut))]);
      parsed = { title: a1.title || a2.title, questions: [...(a1.questions || []), ...(a2.questions || [])] };
    } else {
      parsed = await generate(count, source);
    }

    const questions = (Array.isArray(parsed.questions) ? parsed.questions : []).map((q) => {
      let options = Array.isArray(q.options) ? q.options.map(String) : [];
      if (type === "TRUE_FALSE") options = ["True", "False"];
      if (type === "SHORT_ANSWER") options = [];
      let idx = Number.isInteger(q.correctAnswerIndex) ? q.correctAnswerIndex : 0;
      if (type !== "SHORT_ANSWER" && (idx < 0 || idx >= options.length)) idx = 0;
      return {
        question: String(q.question || "").trim(),
        options, correctAnswerIndex: type === "SHORT_ANSWER" ? -1 : idx,
        modelAnswer: String(q.modelAnswer || ""), explanation: String(q.explanation || ""),
      };
    }).filter((q) => q.question && (type === "SHORT_ANSWER" ? q.modelAnswer : q.options.length >= 2));

    if (!questions.length) throw new ApiError(502, "AI_NO_QUESTIONS", "The AI couldn't build questions from this text. Try different material.");
    res.json({ success: true, title: String(parsed.title || title), questions });
  } catch (e) { await refund(); throw e; }
}));

// ───────────── Exam practice (WAEC / JAMB style, written by the AI) ─────────────
const EXAM_SUBJECTS = {
  "English Language": 1, "Mathematics": 1, "Biology": 1, "Chemistry": 1, "Physics": 1,
  "Economics": 1, "Government": 1, "Literature in English": 1, "Commerce": 1, "Accounting": 1,
};
app.get("/api/exam/subjects", wrap(async (req, res) => {
  res.json({ success: true, exams: ["JAMB", "WAEC"], subjects: Object.keys(EXAM_SUBJECTS) });
}));
app.post("/api/exam/questions", wrap(async (req, res) => {
  const b = req.body || {};
  const exam = String(b.exam || "").toUpperCase() === "WAEC" ? "WAEC" : "JAMB";
  const subject = String(b.subject || "");
  if (!EXAM_SUBJECTS[subject]) throw new ApiError(400, "BAD_SUBJECT", "Choose a subject from the list.");
  const topic = ai.clip(String(b.topic || ""), 120).trim();
  const count = Math.min(Math.max(parseInt(b.questionCount, 10) || 10, 5), 40);
  const difficulty = ["Easy", "Medium", "Hard"].includes(b.difficulty) ? b.difficulty : "Medium";
  const { refund } = await meter(req, "quiz", { cost: credits.quizCost(count) });
  const style = exam === "JAMB"
    ? "JAMB UTME: objective questions with four options (A to D), concise stems, a mix of recall and problem solving."
    : "WAEC (WASSCE) objective paper: four options (A to D), syllabus-based, clear and fairly worded.";
  const generate = async (n) => {
    const raw = await ai.chat({
      feature: "quiz", source: "", json: true,
      system: `You write ORIGINAL exam practice questions for Nigerian secondary school students preparing for ${exam}. Style: ${style} Follow the current Nigerian ${exam} syllabus for the subject. Do NOT copy or quote real past papers; write new questions in the same style. Reply with ONLY a JSON object, no markdown: {"title": string, "questions": [{"question": string, "options": [4 strings], "correctAnswerIndex": 0-3, "explanation": string}]}. Write exactly ${n} ${difficulty.toLowerCase()} questions. Every question has exactly one correct option and a short explanation showing why (and the working for calculations). Never leave out an answer.`,
      messages: [{ role: "user", content: `Subject: ${subject}${topic ? `\nTopic: ${topic}` : "\nCover the main syllabus topics."}` }],
      maxTokens: Math.min(600 + n * 300, 9000),
    });
    try { return ai.parseJsonObject(raw); }
    catch { throw new ApiError(502, "AI_BAD_OUTPUT", "The AI returned unreadable questions. Please try again."); }
  };
  try {
    let parts;
    if (count > 20) { const a = Math.ceil(count / 2); parts = await Promise.all([generate(a), generate(count - a)]); }
    else parts = [await generate(count)];
    const questions = parts.flatMap((p) => (Array.isArray(p.questions) ? p.questions : [])).map((q) => {
      const options = Array.isArray(q.options) ? q.options.map(String).slice(0, 4) : [];
      let idx = Number.isInteger(q.correctAnswerIndex) ? q.correctAnswerIndex : 0;
      if (idx < 0 || idx >= options.length) idx = 0;
      return { question: String(q.question || "").trim(), options, correctAnswerIndex: idx, modelAnswer: "", explanation: String(q.explanation || "") };
    }).filter((q) => q.question && q.options.length === 4);
    if (!questions.length) throw new ApiError(502, "AI_NO_QUESTIONS", "The AI couldn't write questions this time. Please try again.");
    res.json({ success: true, title: `${exam} ${subject}${topic ? " - " + topic : ""} practice`, exam, subject, official: false, questions });
  } catch (e) { await refund(); throw e; }
}));

// ───────────── AI: tutor (Premium unlimited; Free & Lite unlock messages by watching rewarded ads) ─────────────
app.post("/api/tutor/chat", wrap(async (req, res) => {
  // Android sends plain text messages or image/text content blocks for
  // reviewed image attachments and extracted text/CSV files.
  const normalizeMessage = (m) => {
    if (!m || !["user", "assistant"].includes(m.role)) return null;
    let content = m.content;
    if (typeof content === "string") {
      content = ai.clip(content, 60_000).trim();
      return content ? { role: m.role, content } : null;
    }
    if (!Array.isArray(content)) return null;
    const blocks = [];
    let textTotal = 0;
    for (const b of content.slice(0, 12)) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string") {
        const text = ai.clip(b.text, Math.max(0, 60_000 - textTotal));
        textTotal += text.length;
        if (text.trim()) blocks.push({ type: "text", text });
      } else if (b.type === "image" && b.source && b.source.type === "base64") {
        const mime = String(b.source.media_type || "image/jpeg").toLowerCase();
        const data = String(b.source.data || "");
        // Limit decoded image payloads and allow only formats the AI accepts.
        if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mime) ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length > 4_000_000) {
          throw new ApiError(400, "BAD_IMAGE", "The attached image is invalid or too large. Please choose a smaller image.");
        }
        blocks.push({ type: "image", source: { type: "base64", media_type: mime, data } });
      }
    }
    return blocks.length ? { role: m.role, content: blocks } : null;
  };

  const msgs = (Array.isArray(req.body.messages) ? req.body.messages : [])
    .map(normalizeMessage).filter(Boolean).slice(-20);
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") {
    throw new ApiError(400, "NO_MESSAGE", "Please type a question or attach a file/image first.");
  }

  const system = buildTutorSystem({
    illustration: !!req.body.illustration_mode,
    context: ai.clip(req.body.context, 3000).trim(),
  });

  const { refund } = await meter(req, "tutor");
  try {
    const reply = ai.sanitizeSvgBlocks(await ai.chat({
      feature: "tutor", source: req.body.source,
      system,
      messages: msgs,
      maxTokens: 1800,
    }));
    if (!reply) throw new ApiError(502, "AI_EMPTY", "The tutor didn't reply. Please try again.");
    res.json({ success: true, reply });
  } catch (e) { await refund(); throw e; }
}));

// ───────────── AI: generate downloadable study notes ─────────────
app.post("/api/tutor/notes", wrap(async (req, res) => {
  const topic = ai.clip(req.body.topic, 500).trim();
  if (topic.length < 2) throw new ApiError(400, "TOPIC_REQUIRED", "Enter a topic for your study notes.");
  const { premium, refund } = await meter(req, "notes");
  try {
    const notes = await ai.chat({
      feature: "notes", source: req.body.source,
      system: "You are ReadIQ Tutor, an expert study-notes writer. Create accurate, well-organized study notes for the requested topic. Use a clear title, short introduction, meaningful section headings, definitions, key points, examples, and a concise revision summary. Use plain text with readable headings and bullets. Explain at an accessible student level. Do not invent citations or claim facts you cannot support. If the topic is ambiguous, state the interpretation you used.",
      messages: [{ role: "user", content: "Create comprehensive but easy-to-revise study notes on: " + topic }],
      maxTokens: premium ? 3600 : 2400,
    });
    if (!notes) throw new ApiError(502, "AI_EMPTY", "The Tutor couldn't generate notes. Please try again.");
    res.json({ success: true, topic, notes });
  } catch (e) { await refund(); throw e; }
}));

// ───────────── Audio: text-to-speech (needs OPENAI_API_KEY) ─────────────
const VOICES = {
  default: { voice: "alloy" }, male: { voice: "onyx" }, female: { voice: "nova" },
  calm: { voice: "shimmer", speed: 0.92 }, energetic: { voice: "echo", speed: 1.1 },
};
app.post("/api/tts", wrap(async (req, res) => {
  if (!process.env.OPENAI_API_KEY) throw new ApiError(503, "VOICE_NOT_CONFIGURED", "AI voice isn't available yet.");
  const text = ai.clip(req.body.text, 4000).trim();
  if (!text) throw new ApiError(400, "NO_TEXT", "There's no text to read.");
  const v = VOICES[req.body.voiceStyle] || VOICES.default;
  const { refund } = await meter(req, "voice");
  const isBook = String(req.body.source || "").toLowerCase() === "book";                       // novels and books: better-sounding model
  const model = isBook ? (process.env.OPENAI_TTS_MODEL_BOOK || "gpt-4o-mini-tts") : (process.env.OPENAI_TTS_MODEL || "tts-1");
  const ckey = cache.keyFor("tts", model, JSON.stringify(v), text);            // the same page read in the same voice is reused
  const hit = await cache.getBuf("tts", ckey);
  if (hit) { metrics.record({ feature: "tts", cached: true }); return res.type("audio/mpeg").send(hit); }
  const t0 = Date.now();
  try {
    const r = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(model.startsWith("gpt-4o")
        ? { model, input: text, response_format: "mp3", voice: v.voice,   // this model takes style instructions instead of speed
            instructions: v.speed && v.speed < 1 ? "Read calmly and a little slowly, like an audiobook narrator." : v.speed > 1 ? "Read with energy." : "Read clearly and naturally, like an audiobook narrator." }
        : { model, input: text, response_format: "mp3", ...v }),
      signal: AbortSignal.timeout(55_000),
    });
    if (!r.ok) { console.error("TTS error", r.status, (await r.text()).slice(0, 300)); throw new ApiError(502, "VOICE_FAILED", "Voice generation failed. Please try again."); }
    const audio = Buffer.from(await r.arrayBuffer());
    await cache.setBuf("tts", ckey, audio);
    metrics.record({ feature: "tts", chars: text.length, ms: Date.now() - t0 });
    res.type("audio/mpeg").send(audio);
  } catch (e) { metrics.record({ feature: "tts", ok: false, ms: Date.now() - t0 }); await refund(); throw e instanceof ApiError ? e : new ApiError(504, "VOICE_TIMEOUT", "Voice generation took too long. Please try again."); }
}));

// ───────────── Audio: transcription (needs OPENAI_API_KEY) ─────────────
const makeParser = (field, maxMb, tooBigMsg) => {
  const mw = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxMb * 1024 * 1024 } }).single(field);
  return (req, res) => new Promise((ok, no) => mw(req, res, (e) =>
    e ? no(e.code === "LIMIT_FILE_SIZE" ? new ApiError(413, "FILE_TOO_BIG", tooBigMsg) : new ApiError(400, "BAD_UPLOAD", "Couldn't read the upload.")) : ok()));
};
const parseUpload = makeParser("audio", 25, "That recording is too large (25 MB max).");
const parseDocUpload = makeParser("file", 20, "That document is too large (20 MB max).");

app.post("/api/transcribe-audio", wrap(async (req, res) => {
  if (!process.env.OPENAI_API_KEY) throw new ApiError(503, "STT_NOT_CONFIGURED", "Audio transcription isn't available yet.");
  await parseUpload(req, res);
  if (!req.file?.buffer?.length) throw new ApiError(400, "NO_AUDIO", "No audio was received.");
  const { refund } = await meter(req, "transcribe");
  const t0 = Date.now();
  try {
    const form = new FormData();
    form.append("file", new Blob([req.file.buffer], { type: req.file.mimetype || "audio/mp4" }), req.file.originalname || "audio.m4a");
    form.append("model", process.env.OPENAI_STT_MODEL || "whisper-1");
    form.append("response_format", "json");
    const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST", headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form,
      signal: AbortSignal.timeout(170_000),
    });
    if (!r.ok) { console.error("STT error", r.status, (await r.text()).slice(0, 300)); throw new ApiError(502, "STT_FAILED", "Transcription failed. Please try again."); }
    let text = String((await r.json()).text || "").trim();
    let cleaned = false;
    if (text && text.length < 60_000) {
      try {
        text = await ai.chat({
          feature: "transcribe_clean", source: "book",
          system: "You clean up speech transcripts. Fix punctuation, capitalization and paragraph breaks and remove filler words. Never add, remove or change facts. Reply with only the cleaned transcript.",
          messages: [{ role: "user", content: text }], maxTokens: 8000,
        }) || text;
        cleaned = true;
      } catch { /* keep the raw transcript */ }
    }
    metrics.record({ feature: "transcribe", bytes: req.file.buffer.length, ms: Date.now() - t0 });
    res.json({ success: true, text, cleaned });
  } catch (e) { metrics.record({ feature: "transcribe", ok: false, ms: Date.now() - t0 }); await refund(); throw e instanceof ApiError ? e : new ApiError(504, "STT_TIMEOUT", "Transcription took too long. Try a shorter recording."); }
}));

// ───────────── Word/Office → PDF ─────────────
app.post("/api/convert-doc-to-pdf", wrap(async (req, res) => {
  await parseDocUpload(req, res);
  const f = req.file;
  if (!f || !f.buffer || !f.buffer.length) throw new ApiError(400, "NO_FILE", "Choose a document first.");

  const kind = docKind(f.originalname, f.buffer);
  if (!kind) throw new ApiError(415, "UNSUPPORTED", "That file type isn't supported. Use .doc, .docx, .txt or .html.");

  const sub = subscriptionOf(await loadUser(req.uid));
  const refund = await credits.spendConversion(req.uid, credits.ctxFor(sub));
  const t0 = Date.now();
  try {
    const pdf = await convertToPdf({ buffer: f.buffer, kind });
    const base = String(f.originalname || "document").replace(/\.[^.]+$/, "").replace(/[^\w .-]/g, "_").slice(0, 80) || "document";
    const id = await fileStore.put(pdf, `${base}.pdf`);
    metrics.record({ feature: `convert_${kind}`, ms: Date.now() - t0, bytes: pdf.length });
    res.json({ success: true, pdfUrl: `${publicUrl()}/files/${id}.pdf` });
  } catch (e) { metrics.record({ feature: `convert_${kind}`, ok: false, ms: Date.now() - t0 }); await refund(); throw e; }
}));

// ───────────── Credits + usage ─────────────
const ctxOf = async (uid) => credits.ctxFor(subscriptionOf(await loadUser(uid)));

app.get("/api/credits", wrap(async (req, res) => {
  res.json({ success: true, ...(await credits.getBalance(req.uid, await ctxOf(req.uid))) });
}));

// A finished rewarded ad = +2 Silver, up to 5 a day.
// NOTE: trusts the app to say an ad finished (capped per day). Add AdMob server-side verification before launch.
app.post("/api/credits/reward", wrap(async (req, res) => {
  res.json({ success: true, balance: await credits.claimAdReward(req.uid, await ctxOf(req.uid)) });
}));

app.get("/api/ai-usage", wrap(async (req, res) => {
  const ctx = await ctxOf(req.uid);
  res.json({ success: true, isPremium: ctx.unmetered, enforcement: { blocking: true },
    features: await credits.usageReport(req.uid, ctx), wallet: await credits.getBalance(req.uid, ctx) });
}));

// ───────────── Free users: 1-hour pass, paid with credits (Lite and Premium don't need one) ─────────────
app.post("/api/pass/start", wrap(async (req, res) => {
  res.json({ success: true, ...(await credits.buyPass(req.uid, await ctxOf(req.uid))) });
}));
// The old "watch an ad for a 1-hour pass" is gone; old app versions get a clear message.
app.post("/api/feature-pass", wrap(async () => {
  throw new ApiError(410, "UPDATE_REQUIRED", "Please update ReadIQ: ads now earn credits, and a 1-hour pass costs credits.");
}));

// ───────────── Gold: earned from time in the app ─────────────
app.post("/api/gold/heartbeat", wrap(async (req, res) => {
  res.json({ success: true, ...(await credits.heartbeat(req.uid, await ctxOf(req.uid), req.body.seconds)) });
}));
app.post("/api/silver/redeem", wrap(async (req, res) => {
  const ctx = await ctxOf(req.uid);
  const r = await credits.redeemSilver(req.uid, ctx, req.body.days);
  res.json({ success: true, ...r, message: `${r.days} days of Premium added.` });
}));
app.post("/api/silver/transfer", wrap(async (req, res) => {
  const ctx = await ctxOf(req.uid);
  if (!ctx.unmetered) throw new ApiError(403, "PREMIUM_ONLY", "Sending Silver is for Premium members.");
  const email = String(req.body.toEmail || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError(400, "BAD_EMAIL", "Enter the email address the other person uses for ReadIQ.");
  let toUid;
  try { toUid = (await auth.getUserByEmail(email)).uid; }
  catch { throw new ApiError(404, "USER_NOT_FOUND", "No ReadIQ account uses that email."); }
  const r = await credits.transferSilver(req.uid, ctx, toUid, req.body.amount);
  res.json({ success: true, ...r, message: `Sent ${r.sent} Silver. They received ${r.received} (fee ${r.fee}).` });
}));
app.post("/api/gold/redeem", wrap(async (req, res) => {
  const out = await credits.redeemGold(req.uid, req.body.days);
  res.json({ success: true, ...out });
}));

// ───────────── Brain Duel: earn Silver ─────────────
app.get("/api/duel/subjects", (_q, r) => r.json({ success: true, subjects: Object.keys(duel.SUBJECTS), rounds: duel.ROUNDS }));
// Called by the app when someone deletes their account: removes server-side wallet data.
app.post("/api/account/delete", wrap(async (req, res) => {
  await subs.cancel(req.uid); // never delete an account that would go on being charged
  await db.collection("credits").doc(req.uid).delete().catch(() => {});
  res.json({ success: true });
}));
app.post("/api/duel/start", wrap(async (req, res) => {
  res.json({ success: true, ...(await duel.startDuel(req.uid, await ctxOf(req.uid), String(req.body.subject || "general"))) });
}));
app.post("/api/duel/finish", wrap(async (req, res) => {
  res.json(await duel.finishDuel(req.uid, await ctxOf(req.uid), req.body.duelId, req.body.answers));
}));

// ───────────── Welcome trial (7 days of Premium, once per account) ─────────────
app.post("/api/start-trial", wrap(async (req, res) => {
  // Switched off for now. Set TRIALS_ENABLED=true in Render to hand the welcome trial out again.
  if (process.env.TRIALS_ENABLED !== "true") throw new ApiError(403, "TRIAL_DISABLED", "The welcome trial isn't available right now.");
  const ref = userRef(req.uid);
  const out = await db.runTransaction(async (t) => {
    const d = (await t.get(ref)).data() || {};
    if (d.freeTrialUsed) throw new ApiError(409, "TRIAL_USED", "Your free trial has already been used.");
    if (subscriptionOf(d).active) throw new ApiError(409, "ALREADY_SUBSCRIBED", "You already have an active plan.");
    const expiry = Date.now() + TRIAL_DAYS * DAY_MS;
    t.set(ref, { subscriptionTier: "PREMIUM", premiumPlan: "trial", premiumExpiryMs: expiry,
      freeTrialUsed: true, freeTrialStartedAt: Date.now() }, { merge: true });
    return expiry;
  });
  res.json({ success: true, tier: "PREMIUM", plan: "trial", premiumExpiryMs: out });
}));

// ───────────── Payments (Paystack) ─────────────
app.post("/api/init-payment", wrap(async (req, res) => {
  const planKey = String(req.body.plan || "");
  const plan = PLANS[planKey];
  if (!plan) throw new ApiError(400, "BAD_PLAN", "That plan is no longer available.");
  const email = req.email || String(req.body.email || "").trim();
  if (!email) throw new ApiError(400, "NO_EMAIL", "We need an email address on your account to take payment.");

  const current = (await userRef(req.uid).get()).data();
  if (subs.isRenewing(current)) {
    throw new ApiError(409, "ALREADY_RENEWING", "You have a plan that renews automatically. Turn off renewal first.");
  }
  // Only the website asks for this. If it isn't set up, the reply says so and the person chooses again.
  const paystackPlan = req.body.autoRenew === true ? await subs.planFor(planKey) : "";

  const reference = `RIQ${Date.now()}${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const init = await paystack.initTransaction({
    amountNaira: plan.amount, email, reference,
    callbackUrl: `${publicUrl()}/api/payment-callback`,
    metadata: { uid: req.uid, plan: planKey },
    plan: paystackPlan,
  });

  await db.collection("payments").doc(reference).set({
    uid: req.uid, plan: planKey, amount: plan.amount, status: "PENDING",
    autoRenew: !!paystackPlan, planCode: paystackPlan || null,
    transactionReference: reference, createdAt: Date.now(),
  });
  // The app calls the Paystack reference its "transactionReference".
  res.json({ success: true, checkoutUrl: init.checkoutUrl, transactionReference: reference, autoRenew: !!paystackPlan });
}));

/** Marks a payment PAID and gives the plan to its owner. Safe to call twice. */
async function grantPayment(payRef) {
  await db.runTransaction(async (t) => {
    const p = await t.get(payRef);
    const pay = p.data();
    if (!p.exists || pay.status === "PAID") return;
    const plan = PLANS[pay.plan];
    const u = (await t.get(userRef(pay.uid))).data() || {};
    t.set(userRef(pay.uid), {
      subscriptionTier: plan.tier, premiumPlan: pay.plan,
      premiumExpiryMs: nextExpiry(u, plan.tier, plan.days), lastPaymentAt: Date.now(),
    }, { merge: true });
    t.update(payRef, { status: "PAID", paidAt: Date.now() });
  });
}

const paidInFull = (v, pay) => v.status === "success" && v.currency === "NGN" && v.amountKobo >= pay.amount * 100;

app.post("/api/verify-payment", wrap(async (req, res) => {
  const reference = String(req.body.reference || "").trim();
  if (!reference) throw new ApiError(400, "NO_REFERENCE", "Missing payment reference.");
  const doc = await db.collection("payments").doc(reference).get();
  // Plan + owner come from OUR record, never from the app's request.
  if (!doc.exists || doc.data().uid !== req.uid) throw new ApiError(404, "UNKNOWN_PAYMENT", "We couldn't find that payment.");

  const pay = doc.data();
  if (pay.status !== "PAID") {
    const v = await paystack.verify(reference);
    if (v.status !== "success") {
      throw new ApiError(402, "NOT_PAID", "Your payment hasn't been confirmed yet. If you were charged, wait a minute and try again.");
    }
    if (!paidInFull(v, pay)) throw new ApiError(402, "UNDERPAID", "The amount paid doesn't match the plan price. Please contact support.");
    await grantPayment(doc.ref);
    await subs.linkFirstCharge(pay, v);
  }

  const s = subscriptionOf(await loadUser(req.uid));
  res.json({ success: true, tier: s.tier, plan: s.plan, premiumExpiryMs: s.expiry });
}));

app.post("/api/subscription/cancel", wrap(async (req, res) => {
  if (!(await subs.cancel(req.uid))) throw new ApiError(404, "NO_SUBSCRIPTION", "You don't have a renewing plan.");
  res.json({ success: true, message: "Automatic renewal is off. You keep your plan until it ends." });
}));
app.post("/api/subscription/manage", wrap(async (req, res) => {
  res.json({ success: true, url: await subs.manageLink(req.uid) });
}));

// ───────────── Google Play Billing ─────────────
const { makePlay, PlayError } = require("./lib/play");
const play = makePlay({ db });
const asApi = (e) => (e instanceof PlayError ? new ApiError(e.status, e.code, e.message) : e);
app.post("/api/play/verify", wrap(async (req, res) => {
  try {
    const out = await play.verify(req.uid, String(req.body.productId || ""), String(req.body.purchaseToken || ""));
    res.json({ success: true, ...out });
  } catch (e) { throw asApi(e); }
}));

// ───────────── Promo / gift codes ─────────────
app.post("/api/redeem-code", wrap(async (req, res) => {
  const r = await redeemCode(req.uid, req.body.code);
  const when = new Date(r.expiry).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  res.json({ success: true, tier: r.tier, plan: r.plan, premiumExpiryMs: r.expiry,
    message: `Code accepted! You have ${r.tier === "PREMIUM" ? "Premium" : "Lite"} until ${when}.` });
}));

// ───────────── Book downloads for the website ─────────────
// Browsers can't download from gutenberg.org directly (no CORS), so Premium users fetch through here.
// Only a numeric book id is accepted, so this can't be used to fetch anything else.
app.get("/api/books/:id/epub", ratelimit.userLimiter({ name: "books", max: 10, windowSec: 60 }), wrap(async (req, res) => {
  if (!/^[1-9]\d{0,6}$/.test(req.params.id)) throw new ApiError(400, "BAD_BOOK", "That book isn't valid.");
  if (subscriptionOf(await loadUser(req.uid)).tier !== "PREMIUM") throw new ApiError(403, "PREMIUM_ONLY", "Book Library is a ReadIQ Premium feature.");
  const MAX = 30 * 1024 * 1024;
  let r;
  try { r = await fetch(`https://www.gutenberg.org/ebooks/${req.params.id}.epub.images`, { signal: AbortSignal.timeout(45_000) }); }
  catch { throw new ApiError(504, "BOOK_UNAVAILABLE", "Project Gutenberg didn't respond. Please try again."); }
  if (!r.ok || Number(r.headers.get("content-length") || 0) > MAX) throw new ApiError(502, "BOOK_UNAVAILABLE", "That book can't be downloaded right now.");
  const parts = []; let size = 0;
  for await (const chunk of r.body) {
    size += chunk.length;
    if (size > MAX) throw new ApiError(502, "BOOK_UNAVAILABLE", "That book is too large to download.");
    parts.push(chunk);
  }
  res.type("application/epub+zip").send(Buffer.concat(parts));
}));

app.use("/api", (_q, r) => sendError(r, new ApiError(404, "NOT_FOUND", "Unknown endpoint.")));
app.use((err, _q, r, _n) => sendError(r, err));

const port = process.env.PORT || 10000;
app.listen(port, () => console.log(`ReadIQ API listening on :${port}`));
