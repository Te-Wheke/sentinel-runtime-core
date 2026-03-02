const bus = require("../../eventBus");
const tts = require("../tts/ttsAdapter");

// Speech output: runtime -> speak
bus.on("speech.response", async (msg) => {
  try {
    if (!msg?.text) return;
    await tts.speak(msg.text, msg.voice, { interruptible: !!msg.interruptible });
  } catch (e) {
    // Optional: add a listener for "log.error" if you want it visible
    bus.emit("log.error", { scope: "speechPipeline.tts", error: String(e) });
  }
});

// Speech input: STT -> runtime
// Runtime should subscribe to "speech.transcript" (recommended), so pipeline stays decoupled.
function startSpeechPipeline() {
  bus.emit("log.info", {
    scope: "speechPipeline",
    message: "speech pipeline started",
  });
}

module.exports = { startSpeechPipeline };
