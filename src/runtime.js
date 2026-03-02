const axios = require("axios");
const bus = require("./eventBus");

class Runtime {
  constructor(options = {}) {
    this.model = options.model || "black-sentinel-dan";
    this.baseURL = options.baseURL || "http://localhost:11434";

    this.http = axios.create({
      baseURL: this.baseURL,
      timeout: 120000
    });

    this.state = {
      status: "idle",        // idle | running | complete | failed
      prompt: null,
      response: null,
      error: null,
      startedAt: null,
      finishedAt: null,
      durationMs: null
    };
  }

  async start(prompt) {
    if (!prompt) {
      throw new Error("Runtime.start() requires a prompt");
    }

    this._setState({
      status: "running",
      prompt,
      response: null,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: null
    });

    try {
      const res = await this.http.post("/api/generate", {
        model: this.model,
        prompt,
        stream: false
      });

      const finishedAt = Date.now();

      this._setState({
        status: "complete",
        response: res.data.response,
        finishedAt,
        durationMs: finishedAt - this.state.startedAt
      });

    } catch (err) {
      const finishedAt = Date.now();

      this._setState({
        status: "failed",
        error: err.response?.data || err.message,
        finishedAt,
        durationMs: finishedAt - this.state.startedAt
      });
    }
  }

  reset() {
    this._setState({
      status: "idle",
      prompt: null,
      response: null,
      error: null,
      startedAt: null,
      finishedAt: null,
      durationMs: null
    });
  }

  _setState(patch) {
    this.state = { ...this.state, ...patch };
    bus.emit("state:update", this.state);
  }
}

module.exports = Runtime;
