const bus = require("./eventBus");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const OllamaAdapter = require("./ollamaAdapter");

class Runtime {
  constructor(options = {}) {
    this.model = options.model || "black-sentinel-dan";
    this.baseURL = options.baseURL || "http://localhost:11434";

    this.adapter = new OllamaAdapter(this.model);

    this._inFlight = false;

    this.logsDir = path.resolve(process.cwd(), "logs");
    this.historyFile = path.join(this.logsDir, "history.json");
    this.maxHistory = 100;

    this._ensureLogsDir();
    this._ensureHistoryFile();

    this.state = {
      executionId: null,
      status: "idle",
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

  async start(prompt) {
    if (!prompt) {
      throw new Error("Runtime.start() requires a prompt");
    }

    if (this._inFlight) {
      throw new Error("Runtime is already running");
    }

    this._inFlight = true;

    const executionId = crypto.randomUUID();
    const startedAt = Date.now();

    this._setState({
      executionId,
      status: "running",
      prompt,
      response: null,
      error: null,
      startedAt,
      finishedAt: null,
      durationMs: null
    });

    try {
      const result = await this.adapter.generate(prompt);

      const finishedAt = Date.now();
      const durationMs = finishedAt - startedAt;

      if (typeof result === "object" && result?.error) {
        this._setState({
          status: "failed",
          error: result.message,
          finishedAt,
          durationMs
        });
      } else {
        this._setState({
          status: "complete",
          response: result,
          finishedAt,
          durationMs
        });

        // 🔊 Emit speech event for TTS pipeline
        bus.emit("speech.response", {
          text: result,
          voice: "default",
          interruptible: true
        });
      }

      this._writeLog();
      this._updateHistory();

    } catch (err) {
      const finishedAt = Date.now();
      const durationMs = finishedAt - startedAt;

      this._setState({
        status: "failed",
        error: err.message,
        finishedAt,
        durationMs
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
