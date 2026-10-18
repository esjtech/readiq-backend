// Result cache with versions: bump a number below when a prompt or voice setting changes and old entries stop being used.
const crypto = require("crypto");
const kv = require("./kv");

const VERSIONS = { summary: 1, tts: 1 };
const TTL_SEC = { summary: 7 * 86400, tts: 7 * 86400 };
const MAX_BYTES = { summary: 100_000, tts: 800_000 };

const keyFor = (feature, ...parts) =>
  `cache:${feature}:v${VERSIONS[feature] || 1}:` +
  crypto.createHash("sha256").update(parts.map(String).join("\u0000")).digest("hex");

async function getText(feature, key) { return kv.getText(key); }
async function setText(feature, key, text) {
  if (Buffer.byteLength(text) <= (MAX_BYTES[feature] || 100_000)) await kv.setText(key, text, TTL_SEC[feature] || 86400);
}
async function getBuf(feature, key) { return kv.getBuf(key); }
async function setBuf(feature, key, buf) {
  if (buf.length <= (MAX_BYTES[feature] || 100_000)) await kv.setBuf(key, buf, TTL_SEC[feature] || 86400);
}

module.exports = { keyFor, getText, setText, getBuf, setBuf, VERSIONS };
