import { createBus, createRates, createReports, run, watch } from "../src/index.js";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const part = async (name, work) => {
  try { await work(); } catch (error) { problems.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`); }
};
const caught = async (work) => { try { await work(); } catch (error) { return error; } };
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
let loose = 0;
process.on("unhandledRejection", () => loose++);

const TABLE = { EUR: 1, USD: 0.5, GBP: 1.25, SEK: 0.1 };
/** Rates that arrive later: the first one asked for arrives last. */
function service(table = TABLE) {
  const asked = [];
  return {
    asked,
    get(currency) {
      const turns = Math.max(1, 6 - asked.push(currency));
      return (async () => {
        for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
        if (table === "down") throw new Error("the service is down");
        if (!Object.hasOwn(table, currency)) throw Object.assign(new Error(`no rate for ${currency}`), { code: "no_rate" });
        return table[currency];
      })();
    },
  };
}
const bills = [
  { id: 1, customer: "Ada", amount: 1001, currency: "USD" }, // 500.5, so 501
  { id: 2, customer: "Bo", amount: 700, currency: "EUR" },
  { id: 3, customer: "Ada", amount: 400, currency: "GBP" }, // 500
  { id: 4, customer: "Cy, Inc", amount: 5000, currency: "SEK" }, // 500
  { id: 5, customer: "Bo", amount: 1001, currency: "USD" },
];
const odd = { id: 9, customer: "Di", amount: 5, currency: "XXX" };
const ids = (list) => list.map((b) => b.id);
const make = (rates, currency = "EUR") => createReports({ rates, currency });

await part("rates.get", async () => {
  const rates = createRates({ USD: 0.5 });
  const p = rates.get("USD");
  need(typeof p?.then === "function" && (await p) === 0.5, "rates.get of src/rates.js does not give a promise of the rate");
  let q;
  try { q = rates.get("XXX"); } catch { need(false, "rates.get throws at once for an unknown currency, instead of a promise that fails"); }
  need((await caught(() => q))?.code === "no_rate" || !q, "rates.get does not fail with no_rate");
});
await part("total", async () => {
  const total = await make(service()).total(bills);
  need(total === 2702, `total gives ${total}, not 2702`);
  need((await make(service()).total([])) === 0, "the total of no bills is not 0");
  need((await caught(async () => make(service()).total([...bills, odd])))?.code === "no_rate", "total does not fail with no_rate");
});
await part("byCustomer", async () => {
  const r = await make(service()).byCustomer(bills);
  need(same(r, { Ada: 1001, Bo: 1201, "Cy, Inc": 500 }), `byCustomer gives ${JSON.stringify(r)}`);
});
await part("largest", async () => {
  const input = [...bills];
  const r = ids(await make(service()).largest(input, 4));
  need(same(r, [2, 1, 5, 3]), `largest gives the bills ${r}, not 2,1,5,3`);
  need(same(input, bills), "largest changes the list it was given");
});
await part("above", async () => {
  const r = ids(await make(service()).above(bills, 500));
  need(same(r, [1, 2, 5]), `above gives the bills ${r}, not 1,2,5`);
});
await part("csv", async () => {
  const r = await make(service()).csv([bills[0], odd, bills[3]]);
  need(r === 'id,customer,amount,value\n1,Ada,10.01 USD,5.01 EUR\n9,Di,0.05 XXX,?\n4,"Cy, Inc",50.00 SEK,5.00 EUR', `csv gives ${JSON.stringify(r)}`);
  need(/down/.test((await caught(async () => make(service("down")).csv(bills)))?.message), "csv hides that the service is down");
});
await part("letter", async () => {
  const r = await make(service()).letter("{{upper customer}} {{nix}}{{money amount}}, {{id}}: {{money amount}}", { ...bills[0], customer: "$& A" });
  need(r === "$& A 5.01 EUR, 1: 5.01 EUR", `letter gives ${JSON.stringify(r)}`);
  need((await caught(async () => make(service()).letter("{{money amount}}", odd)))?.code === "no_rate", "letter does not fail with no_rate");
  need(/no helper/.test((await caught(async () => make(service()).letter("{{nix amount}}", bills[0])))?.message), "letter does not fail for an unknown helper");
});
await part("one call for each currency", async () => {
  for (const [name, ...more] of [["total"], ["byCustomer"], ["largest", 3], ["above", 1], ["csv"]]) {
    const rates = service();
    const reports = make(rates);
    await reports[name](bills, ...more);
    need(same([...rates.asked].sort(), ["EUR", "GBP", "SEK", "USD"]), `${name} asks for ${[...rates.asked].sort()}, not once for each currency`);
    await reports[name](bills, ...more);
    need(rates.asked.length === 8, `a second ${name} does not ask for the rates again`);
  }
});
await part("watch", async () => {
  const bus = createBus();
  const told = [];
  let others = 0;
  watch(bus, { reports: make(service()), limit: 500, notify: (s) => told.push(s), log: (s) => told.push(`log ${s}`) });
  bus.on("bill", () => others++);
  bus.emit("bill", bills[0]);
  await settle();
  bus.emit("bill", bills[2]);
  await settle();
  bus.emit("bill", odd);
  await settle();
  need(same(told, ["Bill 1 is above 5.00 EUR", "log Bill 9: no rate for XXX"]), `watch tells ${JSON.stringify(told)}`);
  need(others === 3, "watch keeps other listeners from their events");
});
await part("the command line", async () => {
  const go = async (rates, ...argv) => {
    const out = [];
    const err = [];
    const code = await run(argv, { rates, read: () => JSON.stringify(bills), out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  need(same(await go(service(), "total", "f", "EUR"), { code: 0, out: "27.02 EUR", err: "" }), "billfold total is wrong");
  need((await go(service(), "customers", "f", "EUR")).out === "Ada: 10.01 EUR\nBo: 12.01 EUR\nCy, Inc: 5.00 EUR", "billfold customers is wrong");
  need((await go(service(), "largest", "f", "EUR")).out === "2 7.00 EUR\n1 10.01 USD\n5 10.01 USD", "billfold largest is wrong");
  need((await go(service(), "csv", "f", "EUR")).out.split("\n").length === 6, "billfold csv is wrong");
  need(same(await go(service(), "total", "f", "CHF"), { code: 1, out: "", err: "no rate for CHF" }), "billfold does not end with 1 and the reason when a rate is missing");
  need((await go(service("down"), "csv", "f", "EUR")).code === 1, "billfold csv does not end with 1 when the service is down");
  need((await go(service(), "nix", "f", "EUR")).code === 2, "billfold does not end with 2 when called wrongly");
});
await settle();
need(loose === 0, "a promise that fails is not handled by anyone, which would end the program");

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
