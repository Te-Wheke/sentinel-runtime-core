const axios = require("axios");

function toPositiveInt(value, fallback = null) {
  const n = Number.parseInt(value, 10);
  if (Number.isFinite(n) && n > 0) return n;
  return fallback;
}

class OllamaAdapter {
  constructor(model = "black-sentinel-dan", cfg = {}) {
    this.model = model;
    this.baseURL =
      cfg.baseURL ||
      process.env.OLLAMA_BASE_URL ||
      "http://localhost:11434";
  }

  async generate(prompt, cfg = {}) {
    const timeoutMs = toPositiveInt(
      cfg.timeoutMs,
      toPositiveInt(process.env.OLLAMA_TIMEOUT_MS, null)
    );

    try {
      const payload = {
        model: cfg.model || this.model,
        prompt,
        stream: false
      };

      if (
        cfg.options &&
        typeof cfg.options === "object" &&
        !Array.isArray(cfg.options)
      ) {
        payload.options = cfg.options;
      }

      if (typeof cfg.system === "string" && cfg.system.trim()) {
        payload.system = cfg.system;
      }

      if (typeof cfg.think === "boolean") {
        payload.think = cfg.think;
      }

      const requestConfig = {};
      if (typeof timeoutMs === "number") {
        requestConfig.timeout = timeoutMs;
      }

      const res = await axios.post(
        `${this.baseURL}/api/generate`,
        {
          ...payload
        },
        requestConfig
      );

      return res.data.response;
    } catch (err) {
      const msg = String(err?.message || err || "Unknown adapter error");
      const isTimeout =
        err?.code === "ECONNABORTED" ||
        err?.code === "ETIMEDOUT" ||
        /timeout/i.test(msg);

      if (isTimeout) {
        return {
          error: true,
          code: "llm_timeout",
          timeoutMs,
          message:
            typeof timeoutMs === "number"
              ? `LLM generation timed out after ${timeoutMs}ms`
              : msg
        };
      }

      return {
        error: true,
        message: msg
      };
    }
  }
}

module.exports = OllamaAdapter;
