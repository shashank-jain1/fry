import { changesBetween, revert } from "./history.js";
import { ItemError, makeItem } from "./item.js";

export function createStore(items = [], histories = {}) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const history = new Map(Object.entries(histories));
  const find = (id) => {
    const item = byId.get(id);
    if (!item) throw new ItemError(`there is no item ${id}`);
    return item;
  };
  const nextId = () => `i${[...byId.keys()].reduce((max, id) => Math.max(max, Number(id.slice(1))), 0) + 1}`;

  const store = {
    list: () => [...byId.values()],
    get: find,
    /** What has to be ordered again. */
    low: () => store.list().filter((i) => i.reorderAt !== null && i.quantity <= i.reorderAt),
    add(fields) {
      const item = makeItem(nextId(), fields);
      byId.set(item.id, item);
      return item;
    },
    /** Changes the fields that are given. Something is written to the history only if a value is different. */
    update(id, { name, quantity, location, supplier, reorderAt }) {
      const before = find(id);
      const given = Object.fromEntries(Object.entries({ name, quantity, location, supplier, reorderAt }).filter(([, v]) => v !== undefined));
      const after = makeItem(id, { ...before, ...given });
      const changes = changesBetween(before, after);
      if (!changes.length) return before;
      byId.set(id, after);
      history.set(id, [...store.history(id), changes]);
      return after;
    },
    copy(id) {
      const { name, location, supplier, reorderAt } = find(id);
      return store.add({ name, location, supplier, reorderAt });
    },
    history: (id) => history.get(id) ?? [],
    undo(id) {
      const past = store.history(id);
      if (!past.length) return find(id);
      const item = revert(find(id), past.at(-1));
      byId.set(id, item);
      history.set(id, past.slice(0, -1));
      return item;
    },
  };
  return store;
}
