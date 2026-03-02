const bus = require("./eventBus");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const OllamaAdapter = require("./ollamaAdapter");
const {
  emitOperationEvent
} = require("./telemetry/operationLogger");

const DEFAULT_MODEL = "sentinel-voice-model-1.0";
const SPEECH_WORD_LIMIT = 20;
const SPEECH_TIMEOUT_DEFAULT_MS = 50000;
const SPEECH_TIMEOUT_FALLBACK_TEXT =
  "I hit a response-time limit. Please repeat briefly.";
const SPEECH_OPTION_DEFAULTS = {
  num_predict: 64,
  temperature: 0.2
};

function toPositiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function toNumber(value, fallback) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

function toBoolean(value, fallback = false) {
  if (value == null || value === "") return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function truncateToWordLimit(text, limit) {
  const normalized = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    return { text: "", originalWords: 0, finalWords: 0, truncated: false };
  }
  const words = normalized.split(" ");
  if (words.length <= limit) {
    return {
      text: normalized,
      originalWords: words.length,
      finalWords: words.length,
      truncated: false
    };
  }
  const capped = words.slice(0, limit).join(" ");
  return {
    text: capped,
    originalWords: words.length,
    finalWords: limit,
    truncated: true
  };
}

function buildSpeechPrompt(rawPrompt) {
  return [
    "Voice mode context: this input is an STT transcript and may include minor artifacts.",
    "Respond in 20 words or fewer. Keep it concise and direct.",
    `Transcript: ${String(rawPrompt || "").trim()}`
  ].join("\n");
}

class Runtime {
  constructor(options = {}) {
    this.model =
      options.model ||
      process.env.SENTINEL_MODEL ||
      DEFAULT_MODEL;
    this.baseURL =
      options.baseURL ||
      process.env.OLLAMA_BASE_URL ||
      "http://localhost:11434";

    this.adapter = new OllamaAdapter(this.model, {
      baseURL: this.baseURL
    });

    this._inFlight = false;

    this.logsDir = path.resolve(process.cwd(), "logs");
    this.historyFile = path.join(this.logsDir, "history.json");
    this.maxHistory = 100;

    this._ensureLogsDir();
    this._ensureHistoryFile();

    this.state = {
      executionId: null,
      status: "idle",
      source: null,
      sessionId: null,
      utteranceId: null,
      prompt: null,
      response: null,
      error: null,
      startedAt: null,
      finishedAt: null,
      durationMs: null
    };
  }

  _ensureLogsDir() {
    if (!fs.existsSync(this.logsDir)) {
      fs.mkdirSync(this.logsDir, { recursive: true });
    }
  }

  _ensureHistoryFile() {
    if (!fs.existsSync(this.historyFile)) {
      fs.writeFileSync(this.historyFile, "[]");
    }
  }

  async start(prompt, meta = {}) {
    if (!prompt) {
      throw new Error("Runtime.start() requires a prompt");
    }

    if (this._inFlight) {
      throw new Error("Runtime is already running");
    }

    this._inFlight = true;

    const executionId = crypto.randomUUID();
    const startedAt = Date.now();
    const normalizedMeta = {
      source: meta.source || "cli",
      sessionId: meta.sessionId || null,
      utteranceId: meta.utteranceId || null
    };
    const transcriptLagMs =
      typeof meta.transcriptTs === "number"
        ? Math.max(0, startedAt - meta.transcriptTs)
        : null;
    const isSpeechSource = normalizedMeta.source === "speech";
    const speechTimeoutMs = toPositiveInt(
      process.env.OLLAMA_SPEECH_TIMEOUT_MS,
      toPositiveInt(
        process.env.OLLAMA_TIMEOUT_MS,
        SPEECH_TIMEOUT_DEFAULT_MS
      )
    );
    const speechFallbackText = String(
      process.env.SPEECH_TIMEOUT_FALLBACK_TEXT ||
      SPEECH_TIMEOUT_FALLBACK_TEXT
    ).trim() || SPEECH_TIMEOUT_FALLBACK_TEXT;
    const promptForModel = isSpeechSource
      ? buildSpeechPrompt(prompt)
      : prompt;
    const speechGenerateOptions = isSpeechSource
      ? {
          timeoutMs: speechTimeoutMs,
          think: toBoolean(process.env.OLLAMA_SPEECH_THINK, false),
          options: {
            num_predict: toPositiveInt(
              process.env.OLLAMA_NUM_PREDICT,
              SPEECH_OPTION_DEFAULTS.num_predict
            ),
            temperature: toNumber(
              process.env.OLLAMA_TEMPERATURE,
              SPEECH_OPTION_DEFAULTS.temperature
            )
          }
        }
      : {};

    this._setState({
      executionId,
      status: "running",
      source: normalizedMeta.source,
      sessionId: normalizedMeta.sessionId,
      utteranceId: normalizedMeta.utteranceId,
      prompt,
      response: null,
      error: null,
      startedAt,
      finishedAt: null,
      durationMs: null
    });

    emitOperationEvent("runtime.start", {
      executionId,
      source: normalizedMeta.source,
      sessionId: normalizedMeta.sessionId,
      utteranceId: normalizedMeta.utteranceId,
      data: {
        promptLength: prompt.length,
        transcriptLagMs
      }
    });

    const llmStartedAt = Date.now();
    emitOperationEvent("llm.generate.start", {
      executionId,
      source: normalizedMeta.source,
      sessionId: normalizedMeta.sessionId,
      utteranceId: normalizedMeta.utteranceId
    });

    const completeWithResponse = (
      responseText,
      finishedAt,
      durationMs,
      llmMs,
      options = {}
    ) => {
      const speechCap = isSpeechSource
        ? truncateToWordLimit(responseText, SPEECH_WORD_LIMIT)
        : {
            text: responseText,
            originalWords: null,
            finalWords: null,
            truncated: false
          };
      const finalResponseText = speechCap.text;
      const trimmed = finalResponseText.trim();
      const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
      const lineCount = trimmed ? trimmed.split(/\r?\n/).length : 0;

      if (isSpeechSource && speechCap.truncated) {
        emitOperationEvent("llm.output.truncated", {
          executionId,
          source: normalizedMeta.source,
          sessionId: normalizedMeta.sessionId,
          utteranceId: normalizedMeta.utteranceId,
          data: {
            originalWords: speechCap.originalWords,
            finalWords: speechCap.finalWords,
            limitWords: SPEECH_WORD_LIMIT
          }
        });
      }

      if (options.timeoutMeta) {
        emitOperationEvent("llm.generate.timeout", {
          level: "warn",
          executionId,
          source: normalizedMeta.source,
          sessionId: normalizedMeta.sessionId,
          utteranceId: normalizedMeta.utteranceId,
          stageMs: llmMs,
          data: {
            timeoutMs: options.timeoutMeta.timeoutMs
          },
          error: options.timeoutMeta.message
        });

        emitOperationEvent("llm.fallback.used", {
          level: "warn",
          executionId,
          source: normalizedMeta.source,
          sessionId: normalizedMeta.sessionId,
          utteranceId: normalizedMeta.utteranceId,
          stageMs: llmMs,
          data: {
            reason: "timeout",
            timeoutMs: options.timeoutMeta.timeoutMs,
            fallbackTextLength: finalResponseText.length
          }
        });
      } else {
        emitOperationEvent("llm.generate.complete", {
          executionId,
          source: normalizedMeta.source,
          sessionId: normalizedMeta.sessionId,
          utteranceId: normalizedMeta.utteranceId,
          stageMs: llmMs
        });
      }

      this._setState({
        status: "complete",
        response: finalResponseText,
        finishedAt,
        durationMs
      });

      emitOperationEvent("llm.output.analyzed", {
        executionId,
        source: normalizedMeta.source,
        sessionId: normalizedMeta.sessionId,
        utteranceId: normalizedMeta.utteranceId,
        data: {
          responseLength: finalResponseText.length,
          wordCount,
          lineCount
        }
      });

      emitOperationEvent("runtime.complete", {
        executionId,
        source: normalizedMeta.source,
        sessionId: normalizedMeta.sessionId,
        utteranceId: normalizedMeta.utteranceId,
        stageMs: durationMs
      });

      emitOperationEvent("speech.response.emit", {
        executionId,
        source: normalizedMeta.source,
        sessionId: normalizedMeta.sessionId,
        utteranceId: normalizedMeta.utteranceId,
        data: {
          textLength: finalResponseText.length,
          voice: "default"
        }
      });

      bus.emit("speech.response", {
        executionId,
        source: normalizedMeta.source,
        sessionId: normalizedMeta.sessionId,
        utteranceId: normalizedMeta.utteranceId,
        text: finalResponseText,
        voice: "default",
        interruptible: true
      });
    };

    try {
      const result = await this.adapter.generate(
        promptForModel,
        speechGenerateOptions
      );
      const responseText = typeof result === "string"
        ? result
        : String(result ?? "");

      const finishedAt = Date.now();
      const durationMs = finishedAt - startedAt;
      const llmMs = finishedAt - llmStartedAt;
      const isAdapterError = typeof result === "object" && result?.error;

      if (isAdapterError) {
        const isSpeechTimeout =
          isSpeechSource &&
          String(result?.code || "") === "llm_timeout";

        if (isSpeechTimeout) {
          completeWithResponse(
            speechFallbackText,
            finishedAt,
            durationMs,
            llmMs,
            {
              timeoutMeta: {
                timeoutMs:
                  toPositiveInt(result?.timeoutMs, null) || speechTimeoutMs,
                message: String(result?.message || "LLM timeout")
              }
            }
          );
        } else {
          this._setState({
            status: "failed",
            error: result.message,
            finishedAt,
            durationMs
          });

          emitOperationEvent("llm.generate.failed", {
            level: "error",
            executionId,
            source: normalizedMeta.source,
            sessionId: normalizedMeta.sessionId,
            utteranceId: normalizedMeta.utteranceId,
            stageMs: llmMs,
            error: result.message
          });

          emitOperationEvent("runtime.failed", {
            level: "error",
            executionId,
            source: normalizedMeta.source,
            sessionId: normalizedMeta.sessionId,
            utteranceId: normalizedMeta.utteranceId,
            stageMs: durationMs,
            error: result.message
          });

          emitOperationEvent("operation.failed", {
            level: "error",
            executionId,
            source: normalizedMeta.source,
            sessionId: normalizedMeta.sessionId,
            utteranceId: normalizedMeta.utteranceId,
            stageMs: durationMs,
            error: result.message
          });
        }
      } else {
        completeWithResponse(responseText, finishedAt, durationMs, llmMs);
      }

      this._writeLog();
      this._updateHistory();

    } catch (err) {
      const finishedAt = Date.now();
      const durationMs = finishedAt - startedAt;
      const llmMs = finishedAt - llmStartedAt;

      this._setState({
        status: "failed",
        error: err.message,
        finishedAt,
        durationMs
      });

      emitOperationEvent("llm.generate.failed", {
        level: "error",
        executionId,
        source: normalizedMeta.source,
        sessionId: normalizedMeta.sessionId,
        utteranceId: normalizedMeta.utteranceId,
        stageMs: llmMs,
        error: err.message
      });

      emitOperationEvent("runtime.failed", {
        level: "error",
        executionId,
        source: normalizedMeta.source,
        sessionId: normalizedMeta.sessionId,
        utteranceId: normalizedMeta.utteranceId,
        stageMs: durationMs,
        error: err.message
      });

      emitOperationEvent("operation.failed", {
        level: "error",
        executionId,
        source: normalizedMeta.source,
        sessionId: normalizedMeta.sessionId,
        utteranceId: normalizedMeta.utteranceId,
        stageMs: durationMs,
        error: err.message
      });

      this._writeLog();
      this._updateHistory();

    } finally {
      this._inFlight = false;
    }
  }

  reset() {
    if (this._inFlight) {
      throw new Error("Cannot reset while running");
    }

    this._setState({
      executionId: null,
      status: "idle",
      source: null,
      sessionId: null,
      utteranceId: null,
      prompt: null,
      response: null,
      error: null,
      startedAt: null,
      finishedAt: null,
      durationMs: null
    });
  }

  _writeLog() {
    if (!this.state.executionId) return;

    const logData = {
      executionId: this.state.executionId,
      status: this.state.status,
      source: this.state.source,
      sessionId: this.state.sessionId,
      utteranceId: this.state.utteranceId,
      model: this.model,
      prompt: this.state.prompt,
      response: this.state.response,
      error: this.state.error,
      startedAt: this.state.startedAt,
      finishedAt: this.state.finishedAt,
      durationMs: this.state.durationMs
    };

    const filePath = path.join(
      this.logsDir,
      `${this.state.executionId}.json`
    );

    fs.writeFileSync(filePath, JSON.stringify(logData, null, 2));
  }

  _updateHistory() {
    const entry = {
      executionId: this.state.executionId,
      status: this.state.status,
      durationMs: this.state.durationMs,
      timestamp: Date.now()
    };

    const history = JSON.parse(
      fs.readFileSync(this.historyFile, "utf-8")
    );

    history.push(entry);

    if (history.length > this.maxHistory) {
      history.splice(0, history.length - this.maxHistory);
    }

    fs.writeFileSync(
      this.historyFile,
      JSON.stringify(history, null, 2)
    );
  }

  _setState(patch) {
    this.state = { ...this.state, ...patch };

    const snapshot = structuredClone(this.state);
    Object.freeze(snapshot);

    bus.emit("state:update", snapshot);
  }
}

module.exports = Runtime;
