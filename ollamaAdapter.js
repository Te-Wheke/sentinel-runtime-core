const axios = require("axios");

class OllamaAdapter {
  constructor(model = "black-sentinel-dan") {
    this.model = model;
    this.baseURL = "http://localhost:11434";
  }

  async generate(prompt) {
    try {
      const res = await axios.post(`${this.baseURL}/api/generate`, {
        model: this.model,
        prompt,
        stream: false
      });

      return res.data.response;
    } catch (err) {
      return {
        error: true,
        message: err.message
      };
    }
  }
}

module.exports = OllamaAdapter;
