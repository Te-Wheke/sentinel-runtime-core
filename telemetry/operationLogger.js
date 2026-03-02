const fs = require("node:fs");
const path = require("node:path");

const logsDir = path.resolve(process.cwd(), "logs");
const telemetryFile = path.join(logsDir, "operations.jsonl");

function asString(value) {
  if (value == null) return null;
  return String(value);
}

function ensureLogsDir() {
  if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
  }
}

function emitOperationEvent(event, payload = {}) {
  try {
    ensureLogsDir();

    const ts = Date.now();
    const record = {
      ts,
      isoTs: new Date(ts).toISOString(),
      event,
      level: payload.level || "info",
      executionId: payload.executionId || null,
      sessionId: payload.sessionId || null,
      utteranceId: payload.utteranceId || null,
      source: payload.source || null,
      stageMs:
        typeof payload.stageMs === "number" ? payload.stageMs : null,
      data: payload.data || null,
      error: asString(payload.error)
    };

    fs.appendFileSync(telemetryFile, `${JSON.stringify(record)}\n`, "utf8");
  } catch (err) {
    // Telemetry must never break core runtime execution.
    console.error("[telemetry] failed to write event:", err.message);
  }
}

function getTelemetryFilePath() {
  return telemetryFile;
}

module.exports = {
  emitOperationEvent,
  getTelemetryFilePath
};
