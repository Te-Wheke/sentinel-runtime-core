const crypto = require("node:crypto");

function makeId() {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function buildCommand(op, payload = {}, sessionId = null) {
  return {
    id: makeId(),
    type: "command",
    op,
    sessionId: sessionId || null,
    payload: payload || {}
  };
}

function safeParseJsonLine(line) {
  if (!line || !line.trim()) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

module.exports = {
  buildCommand,
  safeParseJsonLine
};
