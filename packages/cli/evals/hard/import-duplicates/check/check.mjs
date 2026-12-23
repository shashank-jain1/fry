import { createBook, importCsv, syncWithPhone } from "../src/index.js";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const lower = (list) => list.map((e) => e.toLowerCase());
const part = async (name, work) => {
  try { await work(); } catch (error) { problems.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`); }
};
const HEAD = "name,email,email2,phone,company,tags\n";
function setup(...contacts) {
  const clock = { time: 100 };
  const book = createBook({ now: () => clock.time });
  for (const c of contacts) book.add(c);
  return { book, clock, load: (time, ...rows) => { clock.time = time; return importCsv(book, HEAD + rows.join("\n") + "\n"); } };
}
const ada = { name: "Ada", emails: ["ada@example.com"], company: "Engines", tags: ["math"] };

await part("someone we have", () => {
  const { book, load } = setup(ada);
  const r = load(200, "A. Lovelace,ADA@Example.com,ada@home.example,555-1,Old Ltd,math fair");
  const [c, ...more] = book.list();
  need(!more.length, "someone with the same e-mail address (in other case) is added again");
  need(r?.added === 0, `added is ${r?.added} although nobody was new`);
  need(c.name === "Ada" && c.company === "Engines", "the import overwrites what was in the address book");
  need(c.phone === "555-1", "the import does not fill in an empty phone");
  need(same(lower(c.emails), ["ada@example.com", "ada@home.example"]), `the addresses are ${c.emails}, the new one should be added once`);
  need(same(c.tags, ["math", "fair"]), `the tags are ${c.tags}, the new one should be added once`);
  need(c.updatedAt === 200, "updatedAt does not change although the import had something new");
  load(300, "A. Lovelace,ada@home.example,,555-9,,fair");
  const again = book.list();
  need(again.length === 1, "someone is not recognized by their second address");
  need(again[0].phone === "555-1", "a second import overwrites the phone");
  need(again[0].updatedAt === 200, "an import with nothing new changes updatedAt");
});
await part("an edit on the phone", () => {
  const { book, load } = setup(ada);
  load(300, "Ada,ada@example.com,,,Engines,math");
  syncWithPhone(book, [{ ...ada, phone: "", company: "Difference", updatedAt: 200 }]);
  need(book.list()[0].company === "Difference", "after an import with nothing new, an edit made on the phone is lost in the next sync");
});
await part("people who are not the same", () => {
  const { book, load } = setup({ name: "John Smith", emails: ["john@example.com"], phone: "555-7" }, { name: "Eve", phone: "555-8" });
  const r = load(200, "John Smith,junior@example.com,,555-7,,", "Eve,,,555-8,,", "John Smith,,,,,");
  need(book.list().length === 5 && r?.added === 3, "people with the same name or phone, but no address in common, are taken for the same");
  need(same(book.list()[0].emails, ["john@example.com"]), "a contact gets the address of someone with the same name");
});
await part("twice in one file", () => {
  const { book, load } = setup();
  const r = load(200, "Bo,bo@example.com,,,,a", "Bo B.,Bo@example.com,,555-2,,b");
  const [c, ...more] = book.list();
  need(!more.length && r?.added === 1, "someone who is in the file twice is added twice");
  need(c.name === "Bo" && c.phone === "555-2" && same(c.tags, ["a", "b"]), "the second row of the same person is not used to fill in what is missing");
});
await part("addresses of two contacts", () => {
  const { book, load } = setup({ name: "First", emails: ["first@example.com"] }, { name: "Second", emails: ["second@example.com"] });
  load(200, "Both,second@example.com,first@example.com,555-3,,");
  const [a, b, ...more] = book.list();
  need(!more.length, "a row with the addresses of two contacts is added as a third one");
  need(a.phone === "555-3" && !b.phone, "a row with the addresses of two contacts does not go to the one with the lowest id");
  need(same(a.emails, ["first@example.com"]) && same(b.emails, ["second@example.com"]), "an address ends up in two contacts, or changes its contact");
});
await part("new people", () => {
  const { book, load } = setup(ada);
  need(load(200, "Cy,cy@example.com,cy@home.example,555-4,Cy & Co,x y").added === 1, "a new person is not added");
  const c = book.list()[1];
  need(c && c.name === "Cy" && c.emails.length === 2 && c.company === "Cy & Co" && c.tags.length === 2, "a new person is not added with everything in the file");
});

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
