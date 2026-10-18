// Holds converted PDFs for a few minutes so the app can download them by an unguessable link.
// Uses Redis when available (survives restarts, works with several instances), memory otherwise.
const crypto = require("crypto");
const kv = require("./kv");

const TTL_SEC = 15 * 60;

async function put(buffer, name) {
  const id = crypto.randomBytes(24).toString("hex");            // 48 hex chars
  await kv.setBuf(`file:${id}`, buffer, TTL_SEC);
  await kv.setText(`filename:${id}`, name, TTL_SEC);
  return id;
}

async function get(id) {
  const buffer = await kv.getBuf(`file:${id}`);
  if (!buffer) return null;
  return { buffer, name: (await kv.getText(`filename:${id}`)) || "document.pdf" };
}

module.exports = { put, get };
