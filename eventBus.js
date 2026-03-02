class EventBus {
  constructor() {
    this.listeners = new Map();
    this.maxListenersPerEvent = 8; // required(4) × 2 policy
  }

  on(event, callback) {
    if (typeof callback !== "function") {
      throw new Error("EventBus.on requires a function callback");
    }

    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }

    const handlers = this.listeners.get(event);

    if (handlers.length >= this.maxListenersPerEvent) {
      throw new Error(
        `Listener limit (${this.maxListenersPerEvent}) exceeded for "${event}"`
      );
    }

    handlers.push(callback);
  }

  emit(event, payload) {
    const handlers = this.listeners.get(event);
    if (!handlers) return;

    for (const cb of [...handlers]) {
      try {
        cb(payload);
      } catch (err) {
        console.error(
          `EventBus handler error for "${event}":`,
          err.message
        );
      }
    }
  }

  remove(event, callback) {
    const handlers = this.listeners.get(event);
    if (!handlers) return;

    const filtered = handlers.filter(cb => cb !== callback);

    if (filtered.length === 0) {
      this.listeners.delete(event);
    } else {
      this.listeners.set(event, filtered);
    }
  }

  clear(event) {
    if (event) {
      this.listeners.delete(event);
    } else {
      this.listeners.clear();
    }
  }
}

module.exports = new EventBus();
