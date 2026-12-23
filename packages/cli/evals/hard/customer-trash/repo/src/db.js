const TABLES = ["customers", "notes", "orders"];

export function createDb() {
  const db = { lastId: 0, nextId: () => ++db.lastId };
  for (const table of TABLES) db[table] = new Map();
  return db;
}

export function snapshot(db) {
  return JSON.stringify({ lastId: db.lastId, ...Object.fromEntries(TABLES.map((t) => [t, [...db[t].values()]])) });
}

export function open(text) {
  const saved = JSON.parse(text);
  const db = createDb();
  db.lastId = saved.lastId;
  for (const table of TABLES) for (const row of saved[table]) db[table].set(row.id, row);
  return db;
}
