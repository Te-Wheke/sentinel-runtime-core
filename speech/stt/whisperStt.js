const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

class WhisperSTT {
  constructor(bus, cfg = {}) {
    this.bus = bus;
    this.running = false;

    this.cfg = {
      whisperBin:
        cfg.whisperBin ||
        path.resolve(process.env.HOME, "whisper.cpp/build/bin/whisper-cli"),

      modelPath:
        cfg.modelPath ||
        path.resolve(process.env.HOME, "whisper.cpp/models/ggml-base.en.bin"),

      sampleRate: 16000,
      silenceMs: 800,        // silence threshold
      minSpeechMs: 500,      // minimum speech duration
      sessionId: "live"
    };
  }

  start() {
    this.running = true;

    const tmpDir = path.join(process.cwd(), "logs", "stt_tmp");
    fs.mkdirSync(tmpDir, { recursive: true });

    const arecord = spawn("arecord", [
      "-f", "S16_LE",
      "-c", "1",
      "-r", String(this.cfg.sampleRate)
    ]);

    let buffer = [];
    let speaking = false;
    let lastSoundTime = 0;
    let speechStartTime = 0;

    arecord.stdout.on("data", (chunk) => {
      if (!this.running) return;

      const now = Date.now();

      const rms = this._calculateRMS(chunk);

      const threshold = 500; // energy threshold

      if (rms > threshold) {
        if (!speaking) {
          speaking = true;
          speechStartTime = now;
        }
        lastSoundTime = now;
        buffer.push(chunk);
      } else if (speaking) {
        if (now - lastSoundTime > this.cfg.silenceMs) {
          // End of speech detected
          speaking = false;

          const speechDuration = now - speechStartTime;

          if (speechDuration > this.cfg.minSpeechMs) {
            this._finalizeUtterance(Buffer.concat(buffer), tmpDir);
          }

          buffer = [];
        } else {
          buffer.push(chunk);
        }
      }
    });

    arecord.on("close", () => {
      if (this.running) this.start();
    });
  }

  stop() {
    this.running = false;
  }

  _calculateRMS(buffer) {
    let sum = 0;
    for (let i = 0; i < buffer.length; i += 2) {
      const sample = buffer.readInt16LE(i);
      sum += sample * sample;
    }
    return Math.sqrt(sum / (buffer.length / 2));
  }

  async _finalizeUtterance(audioBuffer, tmpDir) {
    const wavPath = path.join(tmpDir, `utt_${Date.now()}.wav`);

    fs.writeFileSync(wavPath, audioBuffer);

    const outBase = wavPath.replace(".wav", "");

    const whisper = spawn(this.cfg.whisperBin, [
      "-m", this.cfg.modelPath,
      "-f", wavPath,
      "-nt",
      "-otxt",
      "-of", outBase
    ]);

    whisper.on("close", () => {
      const txtFile = `${outBase}.txt`;
      if (!fs.existsSync(txtFile)) return;

      const text = fs.readFileSync(txtFile, "utf8").trim();

      if (text && text.length > 2) {
        this.bus.emit("speech.transcript", {
          sessionId: this.cfg.sessionId,
          ts: Date.now(),
          text,
          isFinal: true
        });
      }

      try {
        fs.unlinkSync(wavPath);
        fs.unlinkSync(txtFile);
      } catch {}
    });
  }
}

module.exports = { WhisperSTT };
