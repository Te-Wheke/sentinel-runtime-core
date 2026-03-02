class EventBus {
  constructor() {
    this.listeners = new Map();
  }

  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }

    this.listeners.get(event).push(callback);
  }

  emit(event, payload) {
    const handlers = this.listeners.get(event);
    if (!handlers) return;

    for (const cb of handlers) {
      try {
        cb(payload);
      } catch (err) {
        console.error(`EventBus handler error for "${event}":`, err.message);
      }
    }
  }

  remove(event, callback) {
    const handlers = this.listeners.get(event);
    if (!handlers) return;

    this.listeners.set(
      event,
      handlers.filter(cb => cb !== callback)
    );
  }
}

module.exports = new EventBus();
