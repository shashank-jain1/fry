import { createCustomers } from "./customers.js";
import { createDb, open, snapshot } from "./db.js";
import { createExports } from "./exports.js";
import { createMailings } from "./mailings.js";
import { createNotes } from "./notes.js";
import { createOrders } from "./orders.js";
import { createSearch } from "./search.js";
import { createStats } from "./stats.js";

export { AppError } from "./errors.js";

/** `saved` is the text of an earlier `app.save()`. */
export function createApp({ now = () => Date.now(), saved } = {}) {
  const db = saved ? open(saved) : createDb();
  return {
    customers: createCustomers(db),
    notes: createNotes(db),
    orders: createOrders(db, now),
    search: createSearch(db),
    stats: createStats(db),
    mailings: createMailings(db, now),
    exports: createExports(db),
    save: () => snapshot(db),
  };
}
