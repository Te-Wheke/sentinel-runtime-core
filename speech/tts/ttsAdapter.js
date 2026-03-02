const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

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
  }

  speak(text) {
    return new Promise((resolve, reject) => {
      if (!text) return resolve();

      const piper = spawn(this.cfg.piperBin, [
        "--model", this.cfg.modelPath,
        "--output_file", this.cfg.outFile,
        "--input-stdin"
      ]);

      let stderr = "";

      piper.stderr.on("data", (d) => {
        stderr += d.toString();
      });

      piper.stdin.write(text);
      piper.stdin.end();

      piper.on("close", (code) => {
        if (code !== 0) {
          return reject(
            new Error(`Piper exited with code ${code}\n${stderr}`)
          );
        }

        // Play audio
        const aplay = spawn("aplay", [this.cfg.outFile]);

        aplay.on("close", () => {
          resolve();
        });
      });
    });
  }
}

module.exports = new TTSAdapter();
