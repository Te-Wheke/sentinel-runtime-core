const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  emitOperationEvent
} = require("../../telemetry/operationLogger");

function toPositiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  if (Number.isFinite(n) && n > 0) return n;
  return fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function pcm16MonoToWavBuffer(pcm, sampleRate) {
  const audio = pcm.length % 2 === 0 ? pcm : pcm.slice(0, pcm.length - 1);
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2;

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + audio.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(audio.length, 40);

  return Buffer.concat([header, audio]);
}

function normalizeTranscriptText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function deriveRejectReason(text) {
  const normalized = normalizeTranscriptText(text).toUpperCase();
  if (normalized === "[BLANK_AUDIO]") return "blank_audio_token";
  if (normalized === "[SILENCE]" || normalized === "SILENCE") {
    return "silence_token";
  }
  return null;
}

function runWhisperTranscription({ whisperBin, modelPath, wavPath, outBase }) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const txtFile = `${outBase}.txt`;
    let settled = false;
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const whisper = spawn(whisperBin, [
      "-m", modelPath,
      "-f", wavPath,
      "-nt",
      "-otxt",
      "-of", outBase
    ]);

    let whisperStderr = "";
    whisper.stderr.on("data", (chunk) => {
      whisperStderr += chunk.toString();
    });

    whisper.on("error", (err) => {
      finishReject(err);
    });

    whisper.on("close", (code) => {
      finishResolve({
        code,
        txtFile,
        stderr: whisperStderr,
        durationMs: Date.now() - startedAt
      });
    });
  });
}

class WhisperSTT {
  constructor(bus, cfg = {}) {
    this.bus = bus;
    this.running = false;
    this.captureProcess = null;
    this.captureStartTimer = null;
    this.captureStartedAt = null;
    this.captureFailureEmitted = false;
    this.activeInputDevice = null;
    this.blankRejectStreak = 0;
    this.nextUtteranceRmsThreshold = null;

    const sampleRate = toPositiveInt(cfg.sampleRate, 16000);
    const silenceMs = toPositiveInt(cfg.silenceMs, 1400);
    const minSpeechMs = toPositiveInt(cfg.minSpeechMs, 700);
    const maxSpeechMs = toPositiveInt(cfg.maxSpeechMs, 12000);
    const preRollMs = toPositiveInt(cfg.preRollMs, 300);
    const explicitRmsThreshold = toPositiveInt(cfg.rmsThreshold, null);
    const rmsThreshold = explicitRmsThreshold || 250;
    const calibrateMs = toPositiveInt(cfg.calibrateMs, 1200);
    const requireExplicitDevice = cfg.requireExplicitDevice === true;

    const bytesPerMs = Math.max(1, Math.floor((sampleRate * 2) / 1000));
    this.cfg = {
      whisperBin:
        cfg.whisperBin ||
        "whisper-cli",

      modelPath:
        cfg.modelPath ||
        process.env.WHISPER_RS_MODEL ||
        process.env.WHISPER_MODEL ||
        path.resolve(process.env.HOME || "", "models/ggml-base.en.bin"),

      sampleRate,
      silenceMs,
      minSpeechMs,
      maxSpeechMs,
      preRollMs,
      rmsThreshold,
      rmsThresholdExplicit: explicitRmsThreshold != null,
      rmsThresholdSource: explicitRmsThreshold != null ? "env" : "default",
      calibrateMs,
      requireExplicitDevice,
      profile:
        typeof cfg.profile === "string" && cfg.profile.trim()
          ? cfg.profile.trim()
          : "balanced",
      inputDevice:
        typeof cfg.inputDevice === "string" && cfg.inputDevice.trim()
          ? cfg.inputDevice.trim()
          : null,
      captureStartTimeoutMs: toPositiveInt(cfg.captureStartTimeoutMs, 5000),
      minAudioBytes:
        toPositiveInt(cfg.minAudioBytes, 0) ||
        Math.max(1600, Math.floor(minSpeechMs * bytesPerMs * 0.7)),
      sessionId: cfg.sessionId || "live"
    };

    this.preRollBytesLimit = Math.max(
      0,
      Math.floor(this.cfg.preRollMs * bytesPerMs)
    );
  }

  start() {
    if (this.running && this.captureProcess) {
      return;
    }

    const inputDevice = this._resolveInputDevice();
    if (!inputDevice.ok) {
      this._emitCaptureFailed("no_supported_input_device", {
        error: inputDevice.error || "No supported input device resolved",
        data: {
          source: inputDevice.source || "auto",
          detail: inputDevice.detail || null
        }
      });
      return;
    }

    this.activeInputDevice = inputDevice.device;
    this.captureFailureEmitted = false;
    this.running = true;

    emitOperationEvent("stt.capture.device.selected", {
      source: "speech",
      sessionId: this.cfg.sessionId,
      data: {
        inputDevice: this.activeInputDevice,
        source: inputDevice.source
      }
    });

    if (this.cfg.rmsThresholdExplicit) {
      emitOperationEvent("stt.calibration.skipped", {
        source: "speech",
        sessionId: this.cfg.sessionId,
        data: {
          reason: "explicit_threshold",
          appliedThreshold: this.cfg.rmsThreshold
        }
      });
    } else {
      const calibratedThreshold = this._calibrateRmsThreshold();
      if (typeof calibratedThreshold === "number" && Number.isFinite(calibratedThreshold)) {
        this.cfg.rmsThreshold = calibratedThreshold;
        this.cfg.rmsThresholdSource = "calibration";
      } else {
        this.cfg.rmsThresholdSource = "default";
      }
    }

    emitOperationEvent("stt.capture.start", {
      source: "speech",
      sessionId: this.cfg.sessionId,
      data: {
        profile: this.cfg.profile,
        sampleRate: this.cfg.sampleRate,
        silenceMs: this.cfg.silenceMs,
        minSpeechMs: this.cfg.minSpeechMs,
        maxSpeechMs: this.cfg.maxSpeechMs,
        preRollMs: this.cfg.preRollMs,
        rmsThreshold: this.cfg.rmsThreshold,
        rmsThresholdSource: this.cfg.rmsThresholdSource,
        adaptiveRmsThresholdNextUtterance: this.nextUtteranceRmsThreshold,
        inputDevice: this.activeInputDevice,
        requireExplicitDevice: this.cfg.requireExplicitDevice,
        calibrateMs: this.cfg.calibrateMs,
        captureStartTimeoutMs: this.cfg.captureStartTimeoutMs
      }
    });

    const tmpDir = path.join(process.cwd(), "logs", "stt_tmp");
    fs.mkdirSync(tmpDir, { recursive: true });

    const arecord = spawn("arecord", [
      "-D", this.activeInputDevice,
      "-t", "raw",
      "-f", "S16_LE",
      "-c", "1",
      "-r", String(this.cfg.sampleRate)
    ]);
    this.captureProcess = arecord;
    this.captureStartedAt = Date.now();
    let hasAudioData = false;

    let preRollChunks = [];
    let preRollBytes = 0;
    let speechChunks = [];
    let speechBytes = 0;
    let speaking = false;
    let lastSoundTime = 0;
    let speechStartTime = 0;
    let activeSpeechThreshold = this.cfg.rmsThreshold;

    const pushPreRoll = (chunk) => {
      if (this.preRollBytesLimit <= 0) return;
      preRollChunks.push(chunk);
      preRollBytes += chunk.length;
      while (preRollBytes > this.preRollBytesLimit && preRollChunks.length > 0) {
        const dropped = preRollChunks.shift();
        preRollBytes -= dropped.length;
      }
    };

    const resetSpeech = () => {
      speechChunks = [];
      speechBytes = 0;
      speaking = false;
      speechStartTime = 0;
      lastSoundTime = 0;
      activeSpeechThreshold = this.cfg.rmsThreshold;
    };

    const pushSpeechChunk = (chunk) => {
      speechChunks.push(chunk);
      speechBytes += chunk.length;
    };

    const finalizeSpeech = (reason) => {
      if (!speaking) return;

      const now = Date.now();
      const speechDuration = Math.max(0, now - speechStartTime);
      const audio = Buffer.concat(speechChunks, speechBytes);
      const utteranceId = `utt-${Date.now()}`;

      if (
        speechDuration < this.cfg.minSpeechMs ||
        audio.length < this.cfg.minAudioBytes
      ) {
        emitOperationEvent("stt.utterance.discarded", {
          level: "warn",
          source: "speech",
          sessionId: this.cfg.sessionId,
          utteranceId,
          data: {
            reason:
              speechDuration < this.cfg.minSpeechMs
                ? "short_duration"
                : "too_small_buffer",
            finalizeReason: reason,
            speechDurationMs: speechDuration,
            bytes: audio.length,
            rmsThresholdUsed: activeSpeechThreshold,
            minSpeechMs: this.cfg.minSpeechMs,
            minAudioBytes: this.cfg.minAudioBytes
          }
        });
        resetSpeech();
        return;
      }

      emitOperationEvent("stt.utterance.detected", {
        source: "speech",
        sessionId: this.cfg.sessionId,
        utteranceId,
        data: {
          speechDurationMs: speechDuration,
          bytes: audio.length,
          finalizeReason: reason,
          rmsThresholdUsed: activeSpeechThreshold
        }
      });

      this._finalizeUtterance(audio, tmpDir, utteranceId);
      resetSpeech();
    };

    arecord.stdout.on("data", (chunk) => {
      if (!this.running) return;
      if (!hasAudioData) {
        hasAudioData = true;
        this._clearCaptureStartTimer();
      }

      const now = Date.now();
      const rms = this._calculateRMS(chunk);
      const detectionThreshold = speaking
        ? activeSpeechThreshold
        : (
            typeof this.nextUtteranceRmsThreshold === "number"
              ? this.nextUtteranceRmsThreshold
              : this.cfg.rmsThreshold
          );
      const isVoice = rms > detectionThreshold;
      let startedSpeech = false;

      pushPreRoll(chunk);

      if (isVoice) {
        if (!speaking) {
          speaking = true;
          speechStartTime = now;
          activeSpeechThreshold = detectionThreshold;
          if (typeof this.nextUtteranceRmsThreshold === "number") {
            this.nextUtteranceRmsThreshold = null;
          }
          speechChunks = [...preRollChunks];
          speechBytes = preRollBytes;
          startedSpeech = true;
        }
        lastSoundTime = now;
        if (!startedSpeech) {
          pushSpeechChunk(chunk);
        }
      } else if (speaking) {
        if (now - lastSoundTime > this.cfg.silenceMs) {
          finalizeSpeech("silence");
        } else {
          pushSpeechChunk(chunk);
        }
      }

      if (speaking && now - speechStartTime >= this.cfg.maxSpeechMs) {
        finalizeSpeech("max_duration");
      }
    });

    arecord.stderr.on("data", (chunk) => {
      const stderr = chunk.toString().trim();
      if (!stderr) return;
      emitOperationEvent("stt.capture.warning", {
        level: "warn",
        source: "speech",
        sessionId: this.cfg.sessionId,
        data: { stderr }
      });

      if (stderr.toLowerCase().includes("audio open error")) {
        this._emitCaptureFailed("open_error", {
          stageMs:
            typeof this.captureStartedAt === "number"
              ? Date.now() - this.captureStartedAt
              : null,
          error: stderr
        });
      }
    });

    arecord.on("close", (code, signal) => {
      this._clearCaptureStartTimer();
      this.captureProcess = null;
      if (this.running && !hasAudioData && !this.captureFailureEmitted) {
        this._emitCaptureFailed("capture_closed_before_audio", {
          stageMs:
            typeof this.captureStartedAt === "number"
              ? Date.now() - this.captureStartedAt
              : null,
          error: `Capture process exited before audio stream opened (code=${code}, signal=${signal || "none"})`,
          data: { code, signal: signal || null }
        });
      }
      emitOperationEvent("stt.capture.closed", {
        level: this.running ? "warn" : "info",
        source: "speech",
        sessionId: this.cfg.sessionId,
        data: {
          restarting: this.running && !this.captureFailureEmitted,
          code,
          signal: signal || null
        }
      });

      if (this.running && !this.captureFailureEmitted) this.start();
    });

    this._clearCaptureStartTimer();
    this.captureStartTimer = setTimeout(() => {
      if (!this.running || hasAudioData) return;
      this._emitCaptureFailed("no_audio_flow_timeout", {
        stageMs:
          typeof this.captureStartedAt === "number"
            ? Date.now() - this.captureStartedAt
            : null,
        error: "No audio data received from capture source before timeout",
        data: {
          timeoutMs: this.cfg.captureStartTimeoutMs
        }
      });
      if (this.captureProcess && !this.captureProcess.killed) {
        this.captureProcess.kill("SIGTERM");
      }
    }, this.cfg.captureStartTimeoutMs);
    if (typeof this.captureStartTimer.unref === "function") {
      this.captureStartTimer.unref();
    }
  }

  stop() {
    this.running = false;
    this._clearCaptureStartTimer();
    if (this.captureProcess && !this.captureProcess.killed) {
      this.captureProcess.kill("SIGTERM");
    }
  }

  _resolveInputDevice() {
    const explicitInput = this.cfg.inputDevice;
    const probe = this._probeInputDevices();

    if (this.cfg.requireExplicitDevice) {
      if (!explicitInput) {
        return {
          ok: false,
          source: "required",
          error: "Explicit capture device is required",
          detail: "Set SPEECH_INPUT_DEVICE (for example: pipewire)"
        };
      }

      const explicitProbe = this._probeDeviceCapture(explicitInput);
      if (!explicitProbe.ok) {
        return {
          ok: false,
          source: "required",
          error: "Configured capture device failed probe",
          detail: explicitProbe.detail
        };
      }

      return {
        ok: true,
        device: explicitInput,
        source: "env"
      };
    }

    if (explicitInput) {
      const explicitProbe = this._probeDeviceCapture(explicitInput);
      if (!explicitProbe.ok) {
        return {
          ok: false,
          source: "env",
          error: "Configured capture device failed probe",
          detail: explicitProbe.detail
        };
      }
      return {
        ok: true,
        device: explicitInput,
        source: "env"
      };
    }

    const candidates = this._buildAutoDeviceCandidates(probe.names);
    const attempts = [];
    for (const device of candidates) {
      const attempt = this._probeDeviceCapture(device);
      if (attempt.ok) {
        return {
          ok: true,
          device,
          source: "auto"
        };
      }
      attempts.push(`${device}: ${attempt.detail || "probe failed"}`);
    }

    const probeDetail = probe.ok
      ? null
      : `arecord -L probe failed: ${probe.detail || "unknown error"}`;
    const attemptsDetail = attempts.length
      ? attempts.join("; ")
      : "No candidate devices discovered";
    const detail = probeDetail
      ? `${probeDetail}; ${attemptsDetail}`
      : attemptsDetail;

    return {
      ok: false,
      source: "auto",
      error: "No supported capture device found",
      detail
    };
  }

  _probeInputDevices() {
    const probe = spawnSync("arecord", ["-L"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) {
      return {
        ok: false,
        names: [],
        detail:
          probe.error?.message ||
          (probe.stderr || probe.stdout || "").trim() ||
          null
      };
    }

    const names = String(probe.stdout || "")
      .split("\n")
      .filter((line) => line && !/^\s/.test(line))
      .map((line) => line.trim())
      .filter(Boolean);

    return {
      ok: true,
      names,
      detail: null
    };
  }

  _buildAutoDeviceCandidates(names = []) {
    const discovered = Array.isArray(names) ? names : [];
    const known = ["pipewire", "pulse", "default", "sysdefault"];
    const ordered = [];
    const seen = new Set();
    const push = (value) => {
      const key = String(value || "").trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      ordered.push(key);
    };

    for (const key of known) {
      if (discovered.includes(key)) push(key);
    }
    for (const name of discovered) {
      if (name.startsWith("plughw:")) push(name);
    }
    for (const name of discovered) {
      if (name.startsWith("hw:")) push(name);
    }
    for (const key of known) {
      push(key);
    }

    return ordered;
  }

  _probeDeviceCapture(device) {
    const probe = spawnSync("arecord", [
      "-D", device,
      "-q",
      "-t", "raw",
      "-f", "S16_LE",
      "-c", "1",
      "-r", String(this.cfg.sampleRate),
      "-d", "1"
    ], { encoding: null, maxBuffer: 1024 * 1024 });

    if (probe.error || probe.status !== 0) {
      const stderr = Buffer.isBuffer(probe.stderr)
        ? probe.stderr.toString("utf8")
        : String(probe.stderr || "");
      const stdout = Buffer.isBuffer(probe.stdout)
        ? probe.stdout.toString("utf8")
        : String(probe.stdout || "");
      const detail = (
        probe.error?.message ||
        stderr.trim() ||
        stdout.trim() ||
        `arecord exited with code ${probe.status}`
      );
      return { ok: false, detail };
    }

    return { ok: true, detail: null };
  }

  _clearCaptureStartTimer() {
    if (!this.captureStartTimer) return;
    clearTimeout(this.captureStartTimer);
    this.captureStartTimer = null;
  }

  _emitCaptureFailed(reason, { stageMs, data, error } = {}) {
    if (this.captureFailureEmitted) return;
    this.captureFailureEmitted = true;
    this.running = false;
    this._clearCaptureStartTimer();
    emitOperationEvent("stt.capture.failed", {
      level: "error",
      source: "speech",
      sessionId: this.cfg.sessionId,
      stageMs:
        typeof stageMs === "number" && Number.isFinite(stageMs)
          ? stageMs
          : null,
      data: {
        reason,
        inputDevice: this.activeInputDevice || this.cfg.inputDevice || null,
        ...(data || {})
      },
      error: error || null
    });
  }

  _calibrateRmsThreshold() {
    emitOperationEvent("stt.calibration.start", {
      source: "speech",
      sessionId: this.cfg.sessionId,
      data: {
        calibrateMs: this.cfg.calibrateMs,
        sampleRate: this.cfg.sampleRate,
        inputDevice: this.activeInputDevice
      }
    });

    const captureSeconds = Math.max(
      1,
      Math.ceil(this.cfg.calibrateMs / 1000)
    );
    const estimatedBytes =
      this.cfg.sampleRate * 2 * captureSeconds;
    const maxBuffer = Math.max(
      1024 * 1024,
      estimatedBytes + 65536
    );

    const capture = spawnSync("arecord", [
      "-D", this.activeInputDevice,
      "-t", "raw",
      "-f", "S16_LE",
      "-c", "1",
      "-r", String(this.cfg.sampleRate),
      "-d", String(captureSeconds)
    ], { encoding: null, maxBuffer });

    if (capture.error || capture.status !== 0) {
      emitOperationEvent("stt.calibration.skipped", {
        level: "warn",
        source: "speech",
        sessionId: this.cfg.sessionId,
        data: {
          reason: "capture_failed",
          detail:
            capture.error?.message ||
            String(capture.stderr || "").trim() ||
            null
        }
      });
      return null;
    }

    const raw = Buffer.isBuffer(capture.stdout)
      ? capture.stdout
      : Buffer.from(capture.stdout || "");

    if (raw.length < 2) {
      emitOperationEvent("stt.calibration.skipped", {
        level: "warn",
        source: "speech",
        sessionId: this.cfg.sessionId,
        data: {
          reason: "no_audio_samples"
        }
      });
      return null;
    }

    const ambientRmsP95 = this._calculateRmsP95(raw);
    if (!Number.isFinite(ambientRmsP95) || ambientRmsP95 <= 0) {
      emitOperationEvent("stt.calibration.skipped", {
        level: "warn",
        source: "speech",
        sessionId: this.cfg.sessionId,
        data: {
          reason: "invalid_rms_samples"
        }
      });
      return null;
    }

    const appliedThreshold = clamp(
      Math.round(ambientRmsP95 * 2.2),
      90,
      260
    );

    emitOperationEvent("stt.calibration.complete", {
      source: "speech",
      sessionId: this.cfg.sessionId,
      data: {
        ambientRmsP95: Math.round(ambientRmsP95 * 100) / 100,
        appliedThreshold,
        sampleBytes: raw.length
      }
    });

    return appliedThreshold;
  }

  _calculateRmsP95(buffer) {
    const frameBytes = Math.max(
      2,
      Math.floor((this.cfg.sampleRate * 2) / 50)
    );
    const values = [];

    for (let i = 0; i < buffer.length; i += frameBytes) {
      const frame = buffer.subarray(i, Math.min(buffer.length, i + frameBytes));
      if (frame.length < 2) continue;
      values.push(this._calculateRMS(frame));
    }

    if (values.length === 0) return null;
    values.sort((a, b) => a - b);
    const idx = Math.min(
      values.length - 1,
      Math.floor((values.length - 1) * 0.95)
    );
    return values[idx];
  }

  _calculateRMS(buffer) {
    let sum = 0;
    for (let i = 0; i + 1 < buffer.length; i += 2) {
      const sample = buffer.readInt16LE(i);
      sum += sample * sample;
    }
    const sampleCount = Math.max(1, Math.floor(buffer.length / 2));
    return Math.sqrt(sum / sampleCount);
  }

  async transcribeFile(wavPath, opts = {}) {
    const sessionId = opts.sessionId || this.cfg.sessionId;
    const utteranceId = opts.utteranceId || `utt-${Date.now()}`;
    const rawWavPath = String(wavPath || "").trim();
    const resolvedWavPath = rawWavPath ? path.resolve(rawWavPath) : "";

    emitOperationEvent("stt.transcribe.start", {
      source: "speech",
      sessionId,
      utteranceId,
      data: {
        wavPath: resolvedWavPath
      }
    });

    if (!resolvedWavPath || !fs.existsSync(resolvedWavPath)) {
      emitOperationEvent("stt.transcribe.failed", {
        level: "error",
        source: "speech",
        sessionId,
        utteranceId,
        stageMs: 0,
        error: `wav file not found: ${resolvedWavPath}`
      });
      return {
        sessionId,
        utteranceId,
        text: null,
        rejectReason: "missing_wav_file",
        durationMs: 0
      };
    }

    const tmpDir = path.join(process.cwd(), "logs", "stt_tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const outBase = path.join(
      tmpDir,
      `file_${Date.now()}_${Math.random().toString(16).slice(2)}`
    );

    let transcribeResult;
    try {
      transcribeResult = await runWhisperTranscription({
        whisperBin: this.cfg.whisperBin,
        modelPath: this.cfg.modelPath,
        wavPath: resolvedWavPath,
        outBase
      });
    } catch (err) {
      emitOperationEvent("stt.transcribe.failed", {
        level: "error",
        source: "speech",
        sessionId,
        utteranceId,
        stageMs: 0,
        error: `failed to run whisper command ${this.cfg.whisperBin}: ${String(err?.message || err)}`
      });
      return {
        sessionId,
        utteranceId,
        text: null,
        rejectReason: "whisper_failed",
        durationMs: 0
      };
    }

    const { code, txtFile, stderr, durationMs } = transcribeResult;
    const cleanupTxt = () => {
      try {
        if (fs.existsSync(txtFile)) fs.unlinkSync(txtFile);
      } catch {}
    };

    if (code !== 0) {
      emitOperationEvent("stt.transcribe.failed", {
        level: "error",
        source: "speech",
        sessionId,
        utteranceId,
        stageMs: durationMs,
        error: `whisper exited ${code}: ${stderr.trim()}`
      });
      cleanupTxt();
      return {
        sessionId,
        utteranceId,
        text: null,
        rejectReason: "whisper_failed",
        durationMs
      };
    }

    if (!fs.existsSync(txtFile)) {
      emitOperationEvent("stt.transcribe.failed", {
        level: "error",
        source: "speech",
        sessionId,
        utteranceId,
        stageMs: durationMs,
        error: "whisper produced no transcript file"
      });
      return {
        sessionId,
        utteranceId,
        text: null,
        rejectReason: "missing_transcript_file",
        durationMs
      };
    }

    const text = fs.readFileSync(txtFile, "utf8").trim();
    cleanupTxt();

    const rejectReason = deriveRejectReason(text);
    if (rejectReason) {
      emitOperationEvent("stt.transcribe.rejected", {
        level: "warn",
        source: "speech",
        sessionId,
        utteranceId,
        stageMs: durationMs,
        data: {
          reason: rejectReason,
          textLength: text.length
        }
      });

      this.bus.emit("speech.transcript.rejected", {
        sessionId,
        utteranceId,
        ts: Date.now(),
        text,
        reason: rejectReason
      });

      return {
        sessionId,
        utteranceId,
        text,
        rejectReason,
        durationMs
      };
    }

    if (!text || text.length <= 2) {
      emitOperationEvent("stt.transcribe.failed", {
        level: "warn",
        source: "speech",
        sessionId,
        utteranceId,
        stageMs: durationMs,
        error: "transcript empty_or_too_short"
      });
      return {
        sessionId,
        utteranceId,
        text,
        rejectReason: "empty_or_too_short",
        durationMs
      };
    }

    this.bus.emit("speech.transcript", {
      sessionId,
      utteranceId,
      ts: Date.now(),
      text,
      isFinal: true
    });

    emitOperationEvent("stt.transcribe.complete", {
      source: "speech",
      sessionId,
      utteranceId,
      stageMs: durationMs,
      data: {
        textLength: text.length
      }
    });

    return {
      sessionId,
      utteranceId,
      text,
      rejectReason: null,
      durationMs
    };
  }

  async _finalizeUtterance(audioBuffer, tmpDir, utteranceId) {
    const wavPath = path.join(tmpDir, `utt_${Date.now()}.wav`);
    const wavBuffer = pcm16MonoToWavBuffer(audioBuffer, this.cfg.sampleRate);
    fs.writeFileSync(wavPath, wavBuffer);

    const outBase = wavPath.replace(".wav", "");
    const transcribeStartedAt = Date.now();

    emitOperationEvent("stt.transcribe.start", {
      source: "speech",
      sessionId: this.cfg.sessionId,
      utteranceId,
      data: {
        wavPath
      }
    });

    const whisper = spawn(this.cfg.whisperBin, [
      "-m", this.cfg.modelPath,
      "-f", wavPath,
      "-nt",
      "-otxt",
      "-of", outBase
    ]);

    let whisperStderr = "";
    whisper.stderr.on("data", (chunk) => {
      whisperStderr += chunk.toString();
    });

    whisper.on("close", (code) => {
      const txtFile = `${outBase}.txt`;
      const transcribeMs = Date.now() - transcribeStartedAt;
      let failureLogged = false;
      const cleanup = () => {
        for (const file of [wavPath, txtFile]) {
          try {
            if (fs.existsSync(file)) fs.unlinkSync(file);
          } catch {}
        }
      };
      if (code !== 0) {
        emitOperationEvent("stt.transcribe.failed", {
          level: "error",
          source: "speech",
          sessionId: this.cfg.sessionId,
          utteranceId,
          stageMs: transcribeMs,
          error: `whisper exited ${code}: ${whisperStderr.trim()}`
        });
        failureLogged = true;
      }

      if (!fs.existsSync(txtFile)) {
        if (!failureLogged) {
          emitOperationEvent("stt.transcribe.failed", {
            level: "error",
            source: "speech",
            sessionId: this.cfg.sessionId,
            utteranceId,
            stageMs: transcribeMs,
            error: "whisper produced no transcript file"
          });
        }
        cleanup();
        return;
      }

      const text = fs.readFileSync(txtFile, "utf8").trim();
      const normalized = text.replace(/\s+/g, " ").trim().toUpperCase();
      const rejectReason =
        normalized === "[BLANK_AUDIO]"
          ? "blank_audio_token"
          : (
              normalized === "[SILENCE]" ||
              normalized === "SILENCE"
            )
            ? "silence_token"
            : null;

      if (rejectReason === "blank_audio_token") {
        this.blankRejectStreak += 1;
        if (this.blankRejectStreak >= 3) {
          const adjustedThreshold = Math.max(
            15,
            this.cfg.rmsThreshold - 10
          );
          this.blankRejectStreak = 0;
          this.nextUtteranceRmsThreshold = adjustedThreshold;
          emitOperationEvent("stt.capture.tuning.adjusted", {
            level: "warn",
            source: "speech",
            sessionId: this.cfg.sessionId,
            utteranceId,
            data: {
              reason: "consecutive_blank_audio_token",
              consecutiveRejects: 3,
              baseRmsThreshold: this.cfg.rmsThreshold,
              adjustedRmsThreshold: adjustedThreshold,
              appliesTo: "next_utterance"
            }
          });
        }
      } else if (rejectReason) {
        this.blankRejectStreak = 0;
      }

      if (rejectReason) {
        emitOperationEvent("stt.transcribe.rejected", {
          level: "warn",
          source: "speech",
          sessionId: this.cfg.sessionId,
          utteranceId,
          stageMs: transcribeMs,
          data: {
            reason: rejectReason,
            textLength: text.length
          }
        });

        this.bus.emit("speech.transcript.rejected", {
          sessionId: this.cfg.sessionId,
          utteranceId,
          ts: Date.now(),
          text,
          reason: rejectReason
        });

        cleanup();
        return;
      }

      if (text && text.length > 2) {
        this.blankRejectStreak = 0;
        const transcriptTs = Date.now();
        this.bus.emit("speech.transcript", {
          sessionId: this.cfg.sessionId,
          utteranceId,
          ts: transcriptTs,
          text,
          isFinal: true
        });

        emitOperationEvent("stt.transcribe.complete", {
          source: "speech",
          sessionId: this.cfg.sessionId,
          utteranceId,
          stageMs: transcribeMs,
          data: {
            textLength: text.length
          }
        });
      } else {
        this.blankRejectStreak = 0;
        emitOperationEvent("stt.transcribe.failed", {
          level: "warn",
          source: "speech",
          sessionId: this.cfg.sessionId,
          utteranceId,
          stageMs: transcribeMs,
          error: "transcript empty_or_too_short"
        });
      }

      cleanup();
    });
  }
}

module.exports = { WhisperSTT };
