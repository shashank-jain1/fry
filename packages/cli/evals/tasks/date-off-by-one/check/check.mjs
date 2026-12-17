import assert from "node:assert/strict";
const d = await import(new URL("../dates.mjs", import.meta.url));
assert.equal(d.lastDayOfMonth(2024, 2), "2024-02-29");
assert.equal(d.lastDayOfMonth(2023, 2), "2023-02-28");
assert.equal(d.lastDayOfMonth(2024, 12), "2024-12-31");
assert.equal(d.daysInclusive("2024-01-01", "2024-01-03"), 3);
assert.equal(d.daysInclusive("2024-03-10", "2024-03-10"), 1);
assert.equal(d.daysInMonth(2024, 4), 30);
console.log("ok");
