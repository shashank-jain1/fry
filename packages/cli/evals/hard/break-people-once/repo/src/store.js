/**
 * The store, as one server process sees it. In production `backend` is a client for the database on
 * another machine; here it is a Map that several stores can share. Each call is a request of its own.
 */
export class Store {
  constructor(backend = new Map()) {
    this.backend = backend;
  }

  /** The value at a key, or undefined. */
  async get(key) {
    await this.trip();
    const value = this.backend.get(key);
    return value === undefined ? undefined : JSON.parse(value);
  }

  /** All values whose key begins with `prefix`, in the order of their keys. */
  async list(prefix) {
    await this.trip();
    return [...this.backend.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((k) => JSON.parse(this.backend.get(k)));
  }

  async put(key, value) {
    await this.trip();
    this.backend.set(key, JSON.stringify(value));
  }

  async delete(key) {
    await this.trip();
    this.backend.delete(key);
  }

  /** The way to the database and back. */
  trip() {
    return new Promise((done) => setImmediate(done));
  }
}
