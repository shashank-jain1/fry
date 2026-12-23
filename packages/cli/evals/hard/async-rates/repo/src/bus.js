/** Events for whoever wants to know. Listeners are called one after the other and not waited for. */
export function createBus() {
  const listeners = new Map();
  return {
    on: (name, listener) => listeners.set(name, [...(listeners.get(name) ?? []), listener]),
    emit(name, value) {
      for (const listener of listeners.get(name) ?? []) listener(value);
    },
  };
}
