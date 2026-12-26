const { ApiError, sendError } = require("./errors");
const kv = require("./kv");

/** Fixed-window limiter. keyOf(req) decides who is counted (IP before sign-in, uid after). */
function limiter({ name, max, windowSec, keyOf }) {
  return async (req, res, next) => {
    try {
      const win = Math.floor(Date.now() / (windowSec * 1000));
      const n = await kv.incrWindow(`rl:${name}:${keyOf(req)}:${win}`, windowSec + 1);
      res.set({ "X-RateLimit-Limit": String(max), "X-RateLimit-Remaining": String(Math.max(0, max - n)) });
      if (n > max) {
        res.set("Retry-After", String(windowSec));
        return sendError(res, new ApiError(429, "RATE_LIMITED", "Too many requests. Please slow down and try again in a moment."));
      }
    } catch (e) { /* never block real users because the limiter failed */ }
    next();
  };
}

const ipLimiter = ({ max, windowSec }) => limiter({ name: "ip", max, windowSec, keyOf: (req) => req.ip || "unknown" });
const userLimiter = ({ name, max, windowSec }) => limiter({ name, max, windowSec, keyOf: (req) => req.uid || req.ip || "unknown" });

/** Lets one request per person run at a time for slow, expensive jobs (quiz, transcription, conversion). */
function inflight(name, ttlMs = 180_000) {
  return async (req, res, next) => {
    const key = `lock:${name}:${req.uid || req.ip}`;
    let got = true;
    try { got = await kv.setNx(key, "1", ttlMs); } catch (e) { got = true; }
    if (!got) return sendError(res, new ApiError(429, "BUSY", "Your previous request is still running. Please wait for it to finish."));
    let released = false;
    const release = () => { if (released) return; released = true; kv.del(key).catch(() => {}); };
    res.on("finish", release);
    res.on("close", release);
    next();
  };
}

module.exports = { ipLimiter, userLimiter, inflight };
