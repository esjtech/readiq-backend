const { ApiError } = require("./errors");
const metrics = require("./metrics");

// Models are chosen on Render (Environment). Defaults: a solid mini model for study features and a
// cheaper one for novels/books. Change AI_MODEL / AI_MODEL_BOOK there if OpenAI renames or reprices models.
const MODEL = process.env.AI_MODEL || "gpt-5.4-mini";
const BOOK_MODEL = process.env.AI_MODEL_BOOK || "gpt-5.6-luna";
const REASONING = process.env.AI_REASONING_EFFORT || "";   // optional: "low" keeps reasoning models fast and cheap

/** Which model to use. Anything the app marks as a novel/book uses the cheaper one. */
const modelFor = (source) => (String(source || "").toLowerCase() === "book" ? BOOK_MODEL : MODEL);

/** Flattens a system prompt (string or list of text blocks) into one string. */
function systemText(system) {
  if (Array.isArray(system)) return system.map((b) => (typeof b === "string" ? b : b && b.text) || "").filter(Boolean).join("\n\n");
  return String(system || "");
}

/** Converts the app's message format (text and base64 image blocks) into OpenAI chat format. */
function toOpenAiMessages(system, messages) {
  const out = [];
  const sys = systemText(system);
  if (sys) out.push({ role: "system", content: sys });
  for (const m of messages || []) {
    if (typeof m.content === "string") { out.push({ role: m.role, content: m.content }); continue; }
    const parts = [];
    for (const b of m.content || []) {
      if (b.type === "text") parts.push({ type: "text", text: b.text });
      else if (b.type === "image" && b.source && b.source.type === "base64") {
        parts.push({ type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
      }
    }
    if (parts.length) out.push({ role: m.role, content: parts });
  }
  return out;
}

/** Calls OpenAI chat completions and returns the reply text. The key exists only in Render's environment. */
async function chat({ system, messages, maxTokens = 1000, feature = "ai", source = "", json = false }) {
  const t0 = Date.now();
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new ApiError(503, "AI_NOT_CONFIGURED", "AI is not set up on the server yet.");
  const model = modelFor(source);

  const body = {
    model,
    messages: toOpenAiMessages(system, messages),
    // Reasoning models spend part of this budget thinking, so leave headroom beyond the visible answer.
    max_completion_tokens: maxTokens + (REASONING === "minimal" || REASONING === "low" ? 600 : 1800),
  };
  if (REASONING) body.reasoning_effort = REASONING;
  if (json) body.response_format = { type: "json_object" };

  const call = (b) => fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(b),
    signal: AbortSignal.timeout(85_000),
  });

  let res;
  try {
    res = await call(body);
    if (res.status === 400 && body.reasoning_effort) {            // this model doesn't take that setting: retry without it
      const msg = await res.clone().text();
      if (/reasoning_effort/i.test(msg)) { delete body.reasoning_effort; res = await call(body); }
    }
  } catch (e) {
    console.error("AI network error:", e.message);
    metrics.record({ feature, ok: false, ms: Date.now() - t0 });
    throw new ApiError(504, "AI_TIMEOUT", "The AI took too long to respond. Please try again.");
  }
  if (!res.ok) {
    console.error("AI provider error", res.status, (await res.text()).slice(0, 400));
    metrics.record({ feature, ok: false, ms: Date.now() - t0 });
    throw new ApiError(502, "AI_PROVIDER_ERROR", "The AI service is busy right now. Please try again in a moment.");
  }
  const data = await res.json();
  const u = data.usage || {};
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  metrics.record({ feature, ms: Date.now() - t0, inTok: (u.prompt_tokens || 0) - cached, outTok: u.completion_tokens || 0,
    cacheRead: cached, cacheWrite: 0 });
  const choice = (data.choices && data.choices[0]) || {};
  return String((choice.message && choice.message.content) || "").trim();
}

/** Pulls a JSON object out of a model reply, tolerating code fences or chatter. */
function parseJsonObject(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON found");
  return JSON.parse(text.slice(start, end + 1));
}

/** Tutor SVGs render inside the app's WebView, so strip anything active. */
function sanitizeSvgBlocks(text) {
  return text.replace(/\[SVG\]([\s\S]*?)\[\/SVG\]/gi, (_m, svg) => {
    let s = svg.trim()
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
      .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, "")
      .replace(/javascript:/gi, "");
    return /^<svg[\s>]/i.test(s) ? `[SVG]${s}[/SVG]` : "";
  });
}

const clip = (s, n) => String(s ?? "").slice(0, n);

module.exports = { chat, parseJsonObject, sanitizeSvgBlocks, clip, MODEL, BOOK_MODEL, modelFor, toOpenAiMessages };
