const { spawn } = require("node:child_process");
const path = require("node:path");
const bus = require("../../eventBus");
const {
  getRustMediaEngineClient
} = require("../engine/clientRegistry");
const {
  emitOperationEvent
} = require("../../telemetry/operationLogger");

function envFlag(name, fallback = false) {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

class TTSAdapter {
  constructor(cfg = {}) {
    this.cfg = {
      piperBin:
        cfg.piperBin ||
        path.resolve(process.env.HOME, "piper/piper"),

      modelPath:
        cfg.modelPath ||
        path.resolve(process.env.HOME, "piper/en_GB-alan-medium.onnx"),

      outFile:
        cfg.outFile ||
        path.join(process.cwd(), "logs", "tts_output.wav")
    };
    this.strictRust = envFlag("SPEECH_ENGINE_STRICT_RUST", false);
  }

  async speak(text, voice = "default", opts = {}) {
    const engine = String(process.env.SPEECH_ENGINE || "rust")
      .trim()
      .toLowerCase();
    const context = {
      executionId: opts.executionId || null,
      source: opts.source || null,
      sessionId: opts.sessionId || null,
      utteranceId: opts.utteranceId || null
    };

    if (engine === "rust") {
      const client = getRustMediaEngineClient();
      if (!client) {
        const err = new Error(
          "Rust media engine client is unavailable for TTS"
        );
        emitOperationEvent("engine.rust.fallback", {
          level: "warn",
          source: "speech",
          sessionId: context.sessionId,
          utteranceId: context.utteranceId,
          data: {
            stage: "tts",
            reason: "client_unavailable",
            fallback: this.strictRust ? "none" : "node_legacy"
          },
          error: err.message
        });
        if (this.strictRust) {
          throw err;
        }
        return this._legacySpeak(text, voice, opts);
      }

      try {
        await client.speak({
          text: String(text || ""),
          voice,
          executionId: context.executionId,
          source: context.source,
          sessionId: context.sessionId,
          utteranceId: context.utteranceId
        });
        return;
      } catch (err) {
        emitOperationEvent("engine.rust.fallback", {
          level: "warn",
          source: "speech",
          sessionId: context.sessionId,
          utteranceId: context.utteranceId,
          data: {
            stage: "tts",
            reason: "rust_tts_failed",
            fallback: this.strictRust ? "none" : "node_legacy"
          },
          error: String(err?.message || err)
        });
        if (this.strictRust) {
          throw err;
        }
        return this._legacySpeak(text, voice, opts);
      }
    }

    return this._legacySpeak(text, voice, opts);
  }

  _legacySpeak(text, voice = "default", opts = {}) {
    return new Promise((resolve, reject) => {
      const context = {
        executionId: opts.executionId || null,
        source: opts.source || null,
        sessionId: opts.sessionId || null,
        utteranceId: opts.utteranceId || null
      };
      let ttsLifecycleEnded = false;
      const emitSpeechTtsEnd = (status, data = {}) => {
        if (ttsLifecycleEnded) return;
        ttsLifecycleEnded = true;
        bus.emit("speech.tts.end", {
          ...context,
          status,
          ...data
        });
      };

      if (!text) {
        emitOperationEvent("tts.synth.complete", {
          ...context,
          stageMs: 0,
          data: { skipped: true }
        });
        emitOperationEvent("operation.complete", {
          ...context,
          stageMs: 0,
          data: { skipped: true }
        });
        emitSpeechTtsEnd("complete", {
          synthMs: 0,
          playMs: 0,
          skipped: true
        });
        return resolve();
      }

      const synthStartedAt = Date.now();
      bus.emit("speech.tts.start", {
        ...context,
        textLength: text.length,
        voice
      });
      emitOperationEvent("tts.synth.start", {
        ...context,
        data: {
          textLength: text.length,
          voice
        }
      });

      const piper = spawn(this.cfg.piperBin, [
        "--model", this.cfg.modelPath,
        "--output_file", this.cfg.outFile,
        "--input-stdin"
      ]);

      let stderr = "";

      piper.stderr.on("data", (d) => {
        stderr += d.toString();
      });

      piper.on("error", (err) => {
        const synthMs = Date.now() - synthStartedAt;
        emitOperationEvent("tts.synth.failed", {
          ...context,
          level: "error",
          stageMs: synthMs,
          error: err.message
        });
        emitOperationEvent("operation.failed", {
          ...context,
          level: "error",
          stageMs: synthMs,
          error: err.message
        });
        emitSpeechTtsEnd("failed", {
          synthMs,
          playMs: null,
          error: err.message
        });
        reject(err);
      });

      piper.stdin.write(text);
      piper.stdin.end();

      piper.on("close", (code) => {
        const synthMs = Date.now() - synthStartedAt;
        if (code !== 0) {
          const err = new Error(`Piper exited with code ${code}\n${stderr}`);
          emitOperationEvent("tts.synth.failed", {
            ...context,
            level: "error",
            stageMs: synthMs,
            error: err.message
          });
          emitOperationEvent("operation.failed", {
            ...context,
            level: "error",
            stageMs: synthMs,
            error: err.message
          });
          emitSpeechTtsEnd("failed", {
            synthMs,
            playMs: null,
            error: err.message
          });
          return reject(
            err
          );
        }

        emitOperationEvent("tts.synth.complete", {
          ...context,
          stageMs: synthMs
        });

        // Play audio
        const playStartedAt = Date.now();
        emitOperationEvent("tts.play.start", context);
        const aplay = spawn("aplay", [this.cfg.outFile]);
        let playErr = "";

        aplay.stderr.on("data", (d) => {
          playErr += d.toString();
        });

        aplay.on("error", (err) => {
          const playMs = Date.now() - playStartedAt;
          emitOperationEvent("tts.play.failed", {
            ...context,
            level: "error",
            stageMs: playMs,
            error: err.message
          });
          emitOperationEvent("operation.failed", {
            ...context,
            level: "error",
            stageMs: synthMs + playMs,
            error: err.message
          });
          emitSpeechTtsEnd("failed", {
            synthMs,
            playMs,
            error: err.message
          });
          reject(err);
        });

        aplay.on("close", (playCode) => {
          const playMs = Date.now() - playStartedAt;
          if (playCode !== 0) {
            const err = new Error(
              `aplay exited with code ${playCode}\n${playErr}`
            );
            emitOperationEvent("tts.play.failed", {
              ...context,
              level: "error",
              stageMs: playMs,
              error: err.message
            });
            emitOperationEvent("operation.failed", {
              ...context,
              level: "error",
              stageMs: synthMs + playMs,
              error: err.message
            });
            emitSpeechTtsEnd("failed", {
              synthMs,
              playMs,
              error: err.message
            });
            return reject(err);
          }

          emitOperationEvent("tts.play.complete", {
            ...context,
            stageMs: playMs
          });
          emitOperationEvent("operation.complete", {
            ...context,
            stageMs: synthMs + playMs,
            data: {
              synthMs,
              playMs
            }
          });
          emitSpeechTtsEnd("complete", {
            synthMs,
            playMs
          });
          resolve();
        });
      });
    });
  }
}

module.exports = new TTSAdapter();
