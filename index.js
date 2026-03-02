const Runtime = require("./runtime");
const bus = require("./eventBus");
const fs = require("node:fs");
const path = require("node:path");
const {
  emitOperationEvent
} = require("./telemetry/operationLogger");

const { startSpeechPipeline } = require("./speech/pipeline/speechPipeline");
const { startMediaPipeline } = require("./speech/pipeline/mediaPipeline");
const { WhisperSTT } = require("./speech/stt/whisperStt");
const {
  RustMediaEngineClient
} = require("./speech/engine/rustMediaEngineClient");
const {
  setRustMediaEngineClient,
  clearRustMediaEngineClient
} = require("./speech/engine/clientRegistry");

const runtimeModel = (
  process.env.SENTINEL_MODEL ||
  "sentinel-voice-model-1.0"
).trim() || "sentinel-voice-model-1.0";
const runtimeBaseURL = (
  process.env.OLLAMA_BASE_URL ||
  "http://localhost:11434"
).trim() || "http://localhost:11434";

const runtime = new Runtime({
  model: runtimeModel,
  baseURL: runtimeBaseURL
});

const logsDir = path.resolve(process.cwd(), "logs");
const historyFile = path.join(logsDir, "history.json");

/* ===============================
   Core Runtime State Listener
================================= */

bus.on("state:update", (state) => {
  console.clear();

  console.log("=== SENTINEL RUNTIME STATE ===\n");

  console.table({
    executionId: state.executionId,
    status: state.status,
    durationMs: state.durationMs,
    startedAt: state.startedAt
      ? new Date(state.startedAt).toISOString()
      : null,
    finishedAt: state.finishedAt
      ? new Date(state.finishedAt).toISOString()
      : null
  });

  if (state.response) {
    console.log("\n--- MODEL RESPONSE ---\n");
    console.log(state.response);
  }

  if (state.error) {
    console.log("\n--- ERROR ---\n");
    console.error(state.error);
  }
});

/* ===============================
   Dev Telemetry
================================= */

bus.on("log.info", (x) => {
  console.log("[INFO]", x.scope, x.message);
});

bus.on("log.error", (x) => {
  console.error("[ERROR]", x.scope, x.error);
});

bus.on("media.ready", (x) => {
  console.log("[MEDIA READY]", x.kind, x.path);
});

/* ===============================
   CLI Functions
================================= */

async function runPrompt() {
  await runtime.start(
    "Explain event-driven runtimes in 5 sentences.",
    { source: "cli" }
  );
}

function showHistory() {
  if (!fs.existsSync(historyFile)) {
    console.log("No history found.");
    return;
  }

  const history = JSON.parse(
    fs.readFileSync(historyFile, "utf-8")
  );

  console.table(history);
}

function viewExecution(id) {
  const file = path.join(logsDir, `${id}.json`);

  if (!fs.existsSync(file)) {
    console.log("Execution not found.");
    return;
  }

  const data = JSON.parse(fs.readFileSync(file, "utf-8"));
  console.log(JSON.stringify(data, null, 2));
}

async function replayExecution(id) {
  const file = path.join(logsDir, `${id}.json`);

  if (!fs.existsSync(file)) {
    console.log("Execution not found.");
    return;
  }

  const data = JSON.parse(fs.readFileSync(file, "utf-8"));

  if (!data.prompt) {
    console.log("No prompt stored in execution.");
    return;
  }

  await runtime.start(data.prompt, { source: "replay" });
}

function resetRuntime() {
  runtime.reset();
  console.log("Runtime reset.");
}

function envPositiveInt(name) {
  const raw = process.env[name];
  if (raw == null || raw === "") return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function envFlag(name, fallback = false) {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  return fallback;
}

const SPEECH_PROFILES = {
  balanced: {
    sampleRate: 16000,
    silenceMs: 1200,
    minSpeechMs: 450,
    maxSpeechMs: 9000,
    preRollMs: 250,
    captureStartTimeoutMs: 4000,
    calibrateMs: 1200
  },
  high_sensitivity: {
    sampleRate: 16000,
    silenceMs: 1100,
    minSpeechMs: 350,
    maxSpeechMs: 7000,
    preRollMs: 300,
    captureStartTimeoutMs: 5000,
    calibrateMs: 1400
  },
  high_noise_rejection: {
    sampleRate: 16000,
    silenceMs: 800,
    minSpeechMs: 550,
    maxSpeechMs: 6000,
    preRollMs: 250,
    captureStartTimeoutMs: 3500,
    calibrateMs: 1200
  }
};

function resolveSpeechProfile() {
  const requested = String(process.env.SPEECH_PROFILE || "balanced")
    .trim()
    .toLowerCase();
  const profile =
    SPEECH_PROFILES[requested] || SPEECH_PROFILES.balanced;
  const name =
    requested in SPEECH_PROFILES ? requested : "balanced";
  return { name, ...profile };
}

function resolveSpeechSttConfig(sessionId) {
  const profile = resolveSpeechProfile();
  const inputDevice =
    typeof process.env.SPEECH_INPUT_DEVICE === "string" &&
    process.env.SPEECH_INPUT_DEVICE.trim()
      ? process.env.SPEECH_INPUT_DEVICE.trim()
      : null;
  const home = process.env.HOME || "";
  const defaultModelPath = home
    ? `${home}/models/ggml-base.en.bin`
    : "models/ggml-base.en.bin";
  return {
    whisperBin:
      process.env.WHISPER_BIN ||
      "whisper-cli",
    modelPath:
      process.env.WHISPER_RS_MODEL ||
      process.env.WHISPER_MODEL ||
      defaultModelPath,
    sampleRate:
      envPositiveInt("SPEECH_SAMPLE_RATE") || profile.sampleRate,
    rmsThreshold: envPositiveInt("SPEECH_RMS_THRESHOLD"),
    silenceMs:
      envPositiveInt("SPEECH_SILENCE_MS") || profile.silenceMs,
    minSpeechMs:
      envPositiveInt("SPEECH_MIN_SPEECH_MS") || profile.minSpeechMs,
    maxSpeechMs:
      envPositiveInt("SPEECH_MAX_SPEECH_MS") || profile.maxSpeechMs,
    preRollMs:
      envPositiveInt("SPEECH_PREROLL_MS") || profile.preRollMs,
    inputDevice,
    requireExplicitDevice: envFlag(
      "SPEECH_REQUIRE_EXPLICIT_DEVICE",
      false
    ),
    captureStartTimeoutMs:
      envPositiveInt("SPEECH_CAPTURE_START_TIMEOUT_MS") ||
      profile.captureStartTimeoutMs,
    calibrateMs:
      envPositiveInt("SPEECH_CALIBRATE_MS") || profile.calibrateMs,
    sessionId,
    profile: profile.name
  };
}

function resolveSpeechEngineMode() {
  const raw = String(process.env.SPEECH_ENGINE || "rust")
    .trim()
    .toLowerCase();
  return raw || "rust";
}

function resolveRustEngineConfig() {
  const repoRoot = path.resolve(__dirname, "..");
  return {
    socketPath:
      process.env.RUST_ENGINE_SOCKET ||
      "/tmp/sentinel-media-engine.sock",
    autoSpawn: !envFlag("RUST_ENGINE_NO_SPAWN", false),
    binPath:
      process.env.RUST_ENGINE_BIN ||
      path.join(
        repoRoot,
        "sentinel-media-engine",
        "target",
        "release",
        "sentinel-media-engine"
      ),
    commandTimeoutMs: envPositiveInt("RUST_ENGINE_COMMAND_TIMEOUT_MS") || 15000,
    ttsTimeoutMs: envPositiveInt("RUST_ENGINE_TTS_TIMEOUT_MS") || 120000,
    connectRetries: envPositiveInt("RUST_ENGINE_CONNECT_RETRIES") || 60,
    connectRetryDelayMs:
      envPositiveInt("RUST_ENGINE_CONNECT_RETRY_DELAY_MS") || 250
  };
}

function registerRustClientTeardown(client, sessionId) {
  let done = false;
  const closeClient = async (reason) => {
    if (done) return;
    done = true;
    try {
      await client.stopSession(sessionId);
    } catch {}
    try {
      await client.close();
    } catch {}
    clearRustMediaEngineClient();
    emitOperationEvent("engine.rust.shutdown", {
      source: "speech",
      sessionId,
      data: { reason }
    });
  };

  process.once("SIGINT", () => {
    closeClient("sigint").finally(() => {
      process.exit(130);
    });
  });
  process.once("SIGTERM", () => {
    closeClient("sigterm").finally(() => {
      process.exit(143);
    });
  });
  process.once("exit", () => {
    closeClient("process_exit");
  });
}

function normalizeTranscript(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function isBlankAudioMarker(text) {
  const normalized = normalizeTranscript(text);
  return (
    normalized === "[BLANK_AUDIO]" ||
    normalized === "[SILENCE]" ||
    normalized === "SILENCE"
  );
}

/* ===============================
   Speech Mode (with progress logs)
================================= */

async function startSpeechMode() {
  startSpeechPipeline();
  startMediaPipeline();
  const speechSessionId = `session-${Date.now()}`;

  emitOperationEvent("speech.session.start", {
    source: "speech",
    sessionId: speechSessionId
  });

  let busy = false;
  let ttsActive = false;
  let pending = null;
  let lastAcceptedAt = 0;
  let runtimeRaceRetryScheduled = false;
  let runtimeRaceRetryUsed = false;

  function normalizeTranscriptMsg(msg, now = Date.now()) {
    return {
      text: String(msg?.text || "").trim(),
      ts: typeof msg?.ts === "number" ? msg.ts : now,
      isFinal: !!msg?.isFinal,
      sessionId: msg?.sessionId || speechSessionId,
      utteranceId: msg?.utteranceId || `utt-${msg?.ts || now}`
    };
  }

  function queuePendingTranscript(normalized, reason = "busy") {
    pending = normalized;

    emitOperationEvent("speech.input.analyzed", {
      level: "warn",
      source: "speech",
      sessionId: normalized.sessionId,
      utteranceId: normalized.utteranceId,
      data: {
        accepted: false,
        reason: "busy_queued",
        textLength: normalized.text.length
      }
    });

    emitOperationEvent("runtime.queue.delayed", {
      source: "speech",
      sessionId: normalized.sessionId,
      utteranceId: normalized.utteranceId,
      data: {
        reason,
        pendingTextLength: normalized.text.length
      }
    });
  }

  function schedulePendingFlush(origin = "state_update_complete") {
    if (!pending) return;
    const next = pending;
    pending = null;
    const timer = setTimeout(() => {
      dispatchTranscript(next, origin).catch((err) => {
        busy = false;
        bus.emit("log.error", {
          scope: "speechMode.runtime",
          error: String(err)
        });
      });
    }, 0);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  function scheduleRuntimeRaceRetry() {
    if (runtimeRaceRetryScheduled || runtimeRaceRetryUsed) return;
    runtimeRaceRetryScheduled = true;
    const timer = setTimeout(() => {
      runtimeRaceRetryScheduled = false;
      runtimeRaceRetryUsed = true;
      if (!pending || ttsActive) return;
      const next = pending;
      pending = null;
      dispatchTranscript(next, "runtime_race_retry", { ignoreBusy: true })
        .catch((err) => {
          busy = false;
          bus.emit("log.error", {
            scope: "speechMode.runtime",
            error: String(err)
          });
        });
    }, 75);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  async function dispatchTranscript(msg, origin = "speech_transcript", opts = {}) {
    const now = Date.now();
    const normalized = normalizeTranscriptMsg(msg, now);
    const sessionId = normalized.sessionId;
    const utteranceId = normalized.utteranceId;
    const text = normalized.text;

    if (!text || isBlankAudioMarker(text)) {
      emitOperationEvent("speech.transcript.rejected", {
        level: "warn",
        source: "speech",
        sessionId,
        utteranceId,
        data: {
          reason: "blank_audio_guard",
          textLength: text.length
        }
      });
      emitOperationEvent("speech.input.analyzed", {
        level: "warn",
        source: "speech",
        sessionId,
        utteranceId,
        data: {
          accepted: false,
          reason: "blank_audio_guard",
          textLength: text.length
        }
      });
      console.log("I couldn't catch that clearly, please try again.");
      return;
    }

    if (ttsActive && !opts.allowDuringTts) {
      emitOperationEvent("speech.input.analyzed", {
        level: "warn",
        source: "speech",
        sessionId,
        utteranceId,
        data: {
          accepted: false,
          reason: "tts_playback_active",
          textLength: text.length
        }
      });
      return;
    }

    if (busy && !opts.ignoreBusy) {
      queuePendingTranscript(normalized, "busy");
      return;
    }

    emitOperationEvent("speech.input.analyzed", {
      source: "speech",
      sessionId,
      utteranceId,
      data: {
        accepted: true,
        reason: "ready",
        textLength: text.length,
        isFinal: normalized.isFinal
      }
    });

    busy = true;
    console.log("Received transcript:", text);
    console.log("Processing your input...");

    try {
      await runtime.start(text, {
        source: "speech",
        sessionId,
        utteranceId,
        transcriptTs: normalized.ts || now
      });
    } catch (err) {
      const errMessage = String(err?.message || err);
      if (errMessage.includes("Runtime is already running")) {
        pending = normalized;
        emitOperationEvent("speech.input.analyzed", {
          level: "warn",
          source: "speech",
          sessionId,
          utteranceId,
          data: {
            accepted: false,
            reason: "runtime_inflight_race",
            textLength: text.length,
            ts: now
          }
        });
        emitOperationEvent("runtime.queue.delayed", {
          source: "speech",
          sessionId,
          utteranceId,
          data: {
            reason: "runtime_inflight_race",
            pendingTextLength: text.length,
            origin
          }
        });
        emitOperationEvent("runtime.start.deferred", {
          level: "warn",
          source: "speech",
          sessionId,
          utteranceId,
          data: {
            reason: "runtime_inflight_race",
            origin,
            retryScheduled:
              !runtimeRaceRetryScheduled &&
              !runtimeRaceRetryUsed
          }
        });
        scheduleRuntimeRaceRetry();
        return;
      }

      busy = false;
      bus.emit("log.error", {
        scope: "speechMode.runtime",
        error: String(err)
      });
    }
  }

  // Release lock when runtime finishes.
  bus.on("state:update", (state) => {
    console.log("State update:", state.status);
    if (state.status === "complete" || state.status === "failed") {
      busy = false;
      runtimeRaceRetryUsed = false;
      if (pending && !ttsActive) {
        schedulePendingFlush("state_update_complete");
      }
    }
  });

  bus.on("speech.transcript.rejected", (msg) => {
    const now = Date.now();
    const sessionId = msg?.sessionId || speechSessionId;
    const utteranceId = msg?.utteranceId || null;
    const text = msg?.text || "";
    const reason = msg?.reason || "rejected_upstream";

    emitOperationEvent("speech.transcript.rejected", {
      level: "warn",
      source: "speech",
      sessionId,
      utteranceId,
      data: {
        reason,
        textLength: text.length
      }
    });

    emitOperationEvent("speech.input.analyzed", {
      level: "warn",
      source: "speech",
      sessionId,
      utteranceId,
      data: {
        accepted: false,
        reason,
        textLength: text.length,
        ts: now
      }
    });

    console.log("I couldn't catch that clearly, please try again.");
  });

  bus.on("speech.tts.start", (msg) => {
    ttsActive = true;
    console.log("Speaking response...", msg?.executionId || "no-exec-id");
  });

  bus.on("speech.tts.end", () => {
    ttsActive = false;
    console.log("Speech finished, ready for next input.");
    if (!busy && pending) {
      schedulePendingFlush("tts_end");
    }
  });

  bus.on("speech.transcript", async (msg) => {
    if (!msg?.text) return;
    const now = Date.now();
    // Debounce rapid chunk emissions from STT.
    if (now - lastAcceptedAt < 1200) return;
    lastAcceptedAt = now;
    await dispatchTranscript(msg, "speech_transcript");
  });

  const sttConfig = resolveSpeechSttConfig(speechSessionId);
  emitOperationEvent("speech.profile.selected", {
    source: "speech",
    sessionId: speechSessionId,
    data: {
      profile: sttConfig.profile,
      sampleRate: sttConfig.sampleRate,
      silenceMs: sttConfig.silenceMs,
      minSpeechMs: sttConfig.minSpeechMs,
      maxSpeechMs: sttConfig.maxSpeechMs,
      preRollMs: sttConfig.preRollMs,
      rmsThreshold:
        typeof sttConfig.rmsThreshold === "number"
          ? sttConfig.rmsThreshold
          : "auto_calibrate",
      requireExplicitDevice: sttConfig.requireExplicitDevice,
      inputDevice: sttConfig.inputDevice,
      captureStartTimeoutMs: sttConfig.captureStartTimeoutMs,
      calibrateMs: sttConfig.calibrateMs
    }
  });

  const speechEngineMode = resolveSpeechEngineMode();
  const strictRustMode = envFlag("SPEECH_ENGINE_STRICT_RUST", true);

  emitOperationEvent("speech.engine.selected", {
    source: "speech",
    sessionId: speechSessionId,
    data: {
      mode: speechEngineMode,
      strictRustMode
    }
  });

  if (speechEngineMode !== "node") {
    clearRustMediaEngineClient();
    let rustClient = null;
    try {
      rustClient = new RustMediaEngineClient(
        bus,
        resolveRustEngineConfig()
      );
      await rustClient.start();
      setRustMediaEngineClient(rustClient);

      await rustClient.startSession({
        sessionId: speechSessionId,
        stt: sttConfig
      });
      await rustClient.startStt({
        ...sttConfig,
        sessionId: speechSessionId
      });
      registerRustClientTeardown(rustClient, speechSessionId);

      emitOperationEvent("speech.engine.active", {
        source: "speech",
        sessionId: speechSessionId,
        data: {
          mode: "rust"
        }
      });

      console.log("Speech mode running (mic → Rust STT → runtime). Waiting for speech input...");
      return;
    } catch (err) {
      const errorMessage = String(err?.message || err);
      emitOperationEvent("engine.rust.fallback", {
        level: "warn",
        source: "speech",
        sessionId: speechSessionId,
        data: {
          stage: "stt_startup",
          reason: "rust_stt_start_failed",
          fallback: strictRustMode ? "none" : "node_legacy"
        },
        error: errorMessage
      });

      if (rustClient) {
        try {
          await rustClient.close();
        } catch {}
      }
      clearRustMediaEngineClient();

      if (strictRustMode) {
        throw err;
      }

      bus.emit("log.error", {
        scope: "speech.engine",
        error: `Rust speech engine startup failed, falling back to Node STT: ${errorMessage}`
      });
    }
  } else {
    clearRustMediaEngineClient();
  }

  const stt = new WhisperSTT(bus, sttConfig);

  emitOperationEvent("speech.engine.active", {
    source: "speech",
    sessionId: speechSessionId,
    data: {
      mode: "node_legacy"
    }
  });

  console.log("Speech mode running (mic → Node STT → runtime). Waiting for speech input...");
  await stt.start();
}

/* ===============================
   CLI Dispatcher
================================= */

async function main() {
  const cmd = process.argv[2];
  const arg = process.argv[3];

  switch (cmd) {
    case "run":
      await runPrompt();
      break;

    case "history":
      showHistory();
      break;

    case "view":
      if (!arg) {
        console.log("Provide executionId.");
        return;
      }
      viewExecution(arg);
      break;

    case "replay":
      if (!arg) {
        console.log("Provide executionId.");
        return;
      }
      await replayExecution(arg);
      break;

    case "reset":
      resetRuntime();
      break;

    case "speech":
      await startSpeechMode();
      break;

    default:
      console.log(`
Usage:

  node sentinel-runtime-core/index.js run
  node sentinel-runtime-core/index.js history
  node sentinel-runtime-core/index.js view <executionId>
  node sentinel-runtime-core/index.js replay <executionId>
  node sentinel-runtime-core/index.js reset
  node sentinel-runtime-core/index.js speech
      `);
  }
}

main();
