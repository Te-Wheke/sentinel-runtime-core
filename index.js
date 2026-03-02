const Runtime = require("./runtime");
const bus = require("./eventBus");
const fs = require("node:fs");
const path = require("node:path");

const { startSpeechPipeline } = require("./speech/pipeline/speechPipeline");
const { startMediaPipeline } = require("./speech/pipeline/mediaPipeline");
const { WhisperSTT } = require("./speech/stt/whisperStt");

const runtime = new Runtime({
  model: "black-sentinel-dan",
  baseURL: "http://localhost:11434"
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
    "Explain event-driven runtimes in 5 sentences."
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

  await runtime.start(data.prompt);
}

function resetRuntime() {
  runtime.reset();
  console.log("Runtime reset.");
}

/* ===============================
   Speech Mode (with progress logs)
================================= */

async function startSpeechMode() {
  startSpeechPipeline();
  startMediaPipeline();

  let busy = false;
  let pending = null;
  let lastAcceptedAt = 0;

  // Release lock when runtime finishes
  bus.on("state:update", (state) => {
    console.log("State update:", state.status);

    if (state.status === "complete" || state.status === "failed") {
      busy = false;

      // If something was spoken while busy, run latest
      if (pending) {
        const msg = pending;
        pending = null;

        (async () => {
          busy = true;
          console.log("Processing your input...");
          try {
            await runtime.start(msg.text);
          } catch (err) {
            busy = false;
            bus.emit("log.error", {
              scope: "speechMode.runtime",
              error: String(err)
            });
          }
        })();
      }
    }
  });

  // Block STT while TTS is active
  bus.on("speech.transcript", async (msg) => {
    if (!msg?.text) return;

    const now = Date.now();

    // Debounce rapid chunk emissions
    if (now - lastAcceptedAt < 1200) return;

    lastAcceptedAt = now;

    // If TTS is active, block further transcripts until it's done
    if (busy) {
      // Keep the latest transcript while running
      pending = msg;
      return;
    }

    busy = true;

    console.log("Received transcript:", msg.text);
    console.log("Processing your input...");

    try {
      await runtime.start(msg.text);
    } catch (err) {
      busy = false;
      bus.emit("log.error", {
        scope: "speechMode.runtime",
        error: String(err)
      });
    }
  });

  bus.on("speech.response", (msg) => {
    console.log("Speaking response..."); // Log when speaking starts
  });

  bus.on("speech.tts.end", () => {
    console.log("Speech finished, ready for next input.");

    // Resuming listening after TTS ends
    startSpeechMode();  // Restart speech mode to keep listening
  });

  const stt = new WhisperSTT(bus, {
    whisperDir: process.env.WHISPER_DIR || `${process.env.HOME}/whisper.cpp`,
    whisperBin: process.env.WHISPER_BIN || `${process.env.HOME}/whisper.cpp/build/bin/whisper-cli`,
    modelPath: process.env.WHISPER_MODEL || `${process.env.HOME}/whisper.cpp/models/ggml-base.en.bin`,
    chunkSeconds: 3,
    sessionId: "live"
  });

  console.log("Speech mode running (mic → STT → runtime). Waiting for speech input...");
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
