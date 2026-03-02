const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { buildCommand, safeParseJsonLine } = require("./protocol");
const {
  emitOperationEvent
} = require("../../telemetry/operationLogger");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toPositiveInt(v, fallback) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function isTruthyFlag(v) {
  const normalized = String(v || "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(normalized);
}

class RustMediaEngineClient {
  constructor(bus, cfg = {}) {
    this.bus = bus;
    this.cfg = {
      socketPath:
        cfg.socketPath ||
        process.env.RUST_ENGINE_SOCKET ||
        "/tmp/sentinel-media-engine.sock",
      commandTimeoutMs: toPositiveInt(
        cfg.commandTimeoutMs || process.env.RUST_ENGINE_COMMAND_TIMEOUT_MS,
        15000
      ),
      ttsTimeoutMs: toPositiveInt(
        cfg.ttsTimeoutMs || process.env.RUST_ENGINE_TTS_TIMEOUT_MS,
        120000
      ),
      connectRetries: toPositiveInt(
        cfg.connectRetries || process.env.RUST_ENGINE_CONNECT_RETRIES,
        60
      ),
      connectRetryDelayMs: toPositiveInt(
        cfg.connectRetryDelayMs || process.env.RUST_ENGINE_CONNECT_RETRY_DELAY_MS,
        250
      ),
      autoSpawn: cfg.autoSpawn != null
        ? !!cfg.autoSpawn
        : !isTruthyFlag(process.env.RUST_ENGINE_NO_SPAWN),
      binPath:
        cfg.binPath ||
        process.env.RUST_ENGINE_BIN ||
        path.join(
          __dirname,
          "..",
          "..",
          "..",
          "sentinel-media-engine",
          "target",
          "release",
          "sentinel-media-engine"
        ),
      spawnArgs: Array.isArray(cfg.spawnArgs)
        ? cfg.spawnArgs
        : []
    };

    this.socket = null;
    this.child = null;
    this.buffer = "";
    this.pending = new Map();
    this.starting = null;
    this.connected = false;
    this.closed = false;
    this.reconnecting = false;
  }

  async start() {
    if (this.connected) return;
    if (this.starting) {
      await this.starting;
      return;
    }

    this.starting = (async () => {
      await this._spawnIfNeeded();
      await this._connectWithRetries();
      await this.ping();
    })();

    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async ping() {
    return this.sendCommand("health.ping", {}, null, {
      timeoutMs: this.cfg.commandTimeoutMs
    });
  }

  async startSession(opts = {}) {
    return this.sendCommand(
      "session.start",
      {
        sessionId: opts.sessionId || null,
        stt: opts.stt || null
      },
      opts.sessionId || null
    );
  }

  async stopSession(sessionId = null) {
    return this.sendCommand("session.stop", {}, sessionId, {
      timeoutMs: this.cfg.commandTimeoutMs
    });
  }

  async startStt(cfg = {}) {
    const sessionId = cfg.sessionId || null;
    return this.sendCommand("stt.start", cfg, sessionId, {
      timeoutMs: this.cfg.commandTimeoutMs
    });
  }

  async transcribeFile(payload = {}) {
    const sessionId = payload.sessionId || null;
    return this.sendCommand("stt.transcribe_file", payload, sessionId, {
      timeoutMs: this.cfg.commandTimeoutMs
    });
  }

  async stopStt(sessionId = null) {
    return this.sendCommand("stt.stop", {}, sessionId, {
      timeoutMs: this.cfg.commandTimeoutMs
    });
  }

  async speak(payload = {}) {
    const sessionId = payload.sessionId || null;
    return this.sendCommand("tts.speak", payload, sessionId, {
      timeoutMs:
        toPositiveInt(payload.timeoutMs, null) || this.cfg.ttsTimeoutMs
    });
  }

  async cancelTts(sessionId = null) {
    return this.sendCommand("tts.cancel", {}, sessionId, {
      timeoutMs: this.cfg.commandTimeoutMs
    });
  }

  async sendCommand(op, payload = {}, sessionId = null, options = {}) {
    await this.start();
    if (!this.socket || !this.connected) {
      throw new Error("Rust media engine socket is not connected");
    }

    const command = buildCommand(op, payload, sessionId);
    const timeoutMs =
      toPositiveInt(options.timeoutMs, this.cfg.commandTimeoutMs) ||
      this.cfg.commandTimeoutMs;

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(command.id);
        reject(
          new Error(
            `Rust engine command timed out (${timeoutMs}ms): ${op}`
          )
        );
      }, timeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }

      this.pending.set(command.id, {
        resolve,
        reject,
        timer,
        op
      });
    });

    this.socket.write(`${JSON.stringify(command)}\n`, "utf8");
    return promise;
  }

  async close() {
    this.closed = true;
    this._rejectAllPending(
      new Error("Rust media engine client is closing")
    );

    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;

    if (this.child && !this.child.killed) {
      this.child.kill("SIGTERM");
    }
  }

  async _spawnIfNeeded() {
    if (!this.cfg.autoSpawn) return;
    if (this.child && !this.child.killed) return;

    if (!path.isAbsolute(this.cfg.binPath)) {
      this._emitInfo(
        "rustEngine.spawn",
        `using PATH binary: ${this.cfg.binPath}`
      );
    } else if (!fs.existsSync(this.cfg.binPath)) {
      this._emitWarn(
        "rustEngine.spawn",
        `binary not found at ${this.cfg.binPath}; attempting connect only`
      );
      return;
    }

    const args = [
      "--socket",
      this.cfg.socketPath,
      ...this.cfg.spawnArgs
    ];

    this.child = spawn(this.cfg.binPath, args, {
      stdio: ["ignore", "pipe", "pipe"]
    });

    this.child.stdout.on("data", (d) => {
      const msg = d.toString().trim();
      if (msg) {
        this._emitInfo("rustEngine.stdout", msg);
      }
    });

    this.child.stderr.on("data", (d) => {
      const msg = d.toString().trim();
      if (msg) {
        this._emitWarn("rustEngine.stderr", msg);
      }
    });

    this.child.on("close", (code, signal) => {
      this._emitWarn(
        "rustEngine.process",
        `process exited code=${code} signal=${signal || "none"}`
      );
      this.child = null;
      if (!this.closed) {
        this.connected = false;
        this._rejectAllPending(
          new Error("Rust media engine process exited")
        );
      }
    });
  }

  async _connectWithRetries() {
    let lastErr = null;
    for (let attempt = 1; attempt <= this.cfg.connectRetries; attempt += 1) {
      try {
        await this._connectOnce();
        return;
      } catch (err) {
        lastErr = err;
        await sleep(this.cfg.connectRetryDelayMs);
      }
    }
    throw new Error(
      `Unable to connect to rust media engine at ${this.cfg.socketPath}: ${String(lastErr)}`
    );
  }

  _connectOnce() {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.cfg.socketPath);

      const onError = (err) => {
        cleanup();
        socket.destroy();
        reject(err);
      };

      const onConnect = () => {
        cleanup();
        this.socket = socket;
        this.connected = true;
        this.buffer = "";
        this._bindSocketHandlers(socket);
        this._emitInfo(
          "rustEngine.connection",
          `connected to ${this.cfg.socketPath}`
        );
        resolve();
      };

      const cleanup = () => {
        socket.off("error", onError);
        socket.off("connect", onConnect);
      };

      socket.once("error", onError);
      socket.once("connect", onConnect);
    });
  }

  _bindSocketHandlers(socket) {
    socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      this._drainBuffer();
    });

    socket.on("close", () => {
      this.connected = false;
      this.socket = null;
      if (!this.closed) {
        this._emitWarn(
          "rustEngine.connection",
          "socket closed unexpectedly"
        );
        this._rejectAllPending(
          new Error("Rust media engine socket closed")
        );
        this._scheduleReconnect();
      }
    });

    socket.on("error", (err) => {
      this._emitWarn("rustEngine.connection", String(err));
    });
  }

  _drainBuffer() {
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx < 0) break;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      const msg = safeParseJsonLine(line);
      if (!msg) continue;
      this._handleInboundMessage(msg);
    }
  }

  _handleInboundMessage(msg) {
    if (msg.type === "response") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.data ?? {});
      } else {
        pending.reject(
          new Error(
            msg.error || `Rust media engine command failed (${pending.op})`
          )
        );
      }
      return;
    }

    if (msg.type === "event") {
      this._handleEngineEvent(msg);
    }
  }

  _handleEngineEvent(event) {
    const name = String(event.name || "").trim();
    const sessionId = event.sessionId || null;
    const utteranceId = event.utteranceId || null;
    const level = String(event.level || "info");
    const stageMs =
      typeof event.stageMs === "number" ? event.stageMs : null;
    const data =
      event.data && typeof event.data === "object"
        ? event.data
        : {};
    const error = event.error == null ? null : String(event.error);

    if (name) {
      emitOperationEvent(name, {
        level,
        source: "speech",
        sessionId,
        utteranceId,
        stageMs,
        data,
        error
      });
    }

    if (name === "speech.transcript") {
      this.bus.emit("speech.transcript", {
        sessionId,
        utteranceId,
        ts:
          typeof data.ts === "number"
            ? data.ts
            : Date.now(),
        text: String(data.text || ""),
        isFinal: data.isFinal !== false
      });
      return;
    }

    if (name === "speech.transcript.rejected") {
      this.bus.emit("speech.transcript.rejected", {
        sessionId,
        utteranceId,
        ts:
          typeof data.ts === "number"
            ? data.ts
            : Date.now(),
        text: String(data.text || ""),
        reason: String(data.reason || "rejected_upstream")
      });
      return;
    }

    if (name === "speech.tts.start") {
      this.bus.emit("speech.tts.start", {
        executionId: data.executionId || null,
        source: data.source || null,
        sessionId,
        utteranceId,
        textLength:
          typeof data.textLength === "number"
            ? data.textLength
            : null,
        voice: data.voice || "default"
      });
      return;
    }

    if (name === "speech.tts.end") {
      this.bus.emit("speech.tts.end", {
        executionId: data.executionId || null,
        source: data.source || null,
        sessionId,
        utteranceId,
        status: data.status || "complete",
        synthMs:
          typeof data.synthMs === "number"
            ? data.synthMs
            : null,
        playMs:
          typeof data.playMs === "number"
            ? data.playMs
            : null,
        skipped: !!data.skipped,
        error: data.error || null
      });
      return;
    }

    if (name === "log.info") {
      this.bus.emit("log.info", {
        scope: data.scope || "rustEngine",
        message: data.message || ""
      });
      return;
    }

    if (name === "log.error") {
      this.bus.emit("log.error", {
        scope: data.scope || "rustEngine",
        error: data.error || error || ""
      });
      return;
    }
  }

  _emitInfo(scope, message) {
    this.bus.emit("log.info", { scope, message });
  }

  _emitWarn(scope, message) {
    this.bus.emit("log.error", { scope, error: message });
    emitOperationEvent("engine.rust.warning", {
      level: "warn",
      source: "speech",
      data: { scope, message }
    });
  }

  _rejectAllPending(err) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }

  _scheduleReconnect() {
    if (this.closed || this.reconnecting) return;
    this.reconnecting = true;

    const run = async () => {
      try {
        await this._spawnIfNeeded();
        await this._connectWithRetries();
        this._emitInfo("rustEngine.connection", "reconnected");
      } catch (err) {
        this._emitWarn(
          "rustEngine.connection",
          `reconnect failed: ${String(err?.message || err)}`
        );
      } finally {
        this.reconnecting = false;
      }
    };

    const timer = setTimeout(() => {
      run().catch(() => {});
    }, this.cfg.connectRetryDelayMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }
}

module.exports = {
  RustMediaEngineClient
};
