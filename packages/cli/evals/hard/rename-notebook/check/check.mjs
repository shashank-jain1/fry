import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const bin = resolve("bin/jotter.js");

function start(data) {
  const dir = mkdtempSync(join(tmpdir(), "check-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "data.json");
  if (data) writeFileSync(path, JSON.stringify(data));
  const run = (...argv) => {
    const r = spawnSync(process.execPath, [bin, ...argv], { cwd: dir, encoding: "utf8", env: { ...process.env, JOTTER_DATA: path } });
    return { code: r.status, out: r.stdout.trimEnd(), err: r.stderr.trimEnd() };
  };
  const file = (name, value) => { writeFileSync(join(dir, name), JSON.stringify(value)); return name; };
  return { run, file, saved: () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}) };
}
const text = (v) => JSON.stringify(v);
const hint = (r) => /notebook/i.test(r.err);

// The new words, on new data
{
  const { run, saved } = start();
  need(!/folder/i.test(run("notebook", "list").out), "an empty list still speaks of folders");
  const made = run("notebook", "add", "Work");
  need(made.code === 0 && /notebook/.test(made.out) && !/folder/i.test(made.out), "notebook add does not work, or its message still says folder");
  const added = run("add", "Call", "--notebook", "work", "--tag", "phone", "--text", "soon");
  need(added.code === 0 && !/folder/i.test(added.out) && !added.err, "add --notebook does not work, or its message still says folder");
  need(run("list", "--notebook", "Work").out === "Work: Call", "list --notebook does not work with the default template");
  need(run("search", "notebook:Work", "tag:phone").out === "Work: Call", "a search with notebook:Work finds nothing");
  need(run("search", 'notebook:"Work"').out === "Work: Call", 'a search with notebook:"Work" finds nothing');
  need(run("search", "notebook:Home").out === "", "a search with notebook:Home finds notes of another notebook");
  need(run("template", "<{{notebook}}> {{title}}").code === 0 && run("list").out === "<Work> Call", "{{notebook}} in a template is not replaced");
  need(run("notebook", "list").out === "Work (1)", "notebook list does not work");
  for (const r of [run("notebook", "remove", "Work"), run("notebook", "add", "WORK"), run("add", "x"), run("list", "--notebook", "Attic")]) need(r.code === 1 && /notebook/i.test(r.err) && !/folder/i.test(r.err), `an error message still says folder: ${r.err}`);
  const d = saved();
  need(d.version === 3 && !/folder/i.test(text(d)), "newly saved data still says folder, or is not version 3");
  need(Array.isArray(d.notebooks) && d.notes?.[0]?.notebookId === d.notebooks[0]?.id, "the saved data does not have notebooks and notebookId");
  need(!/folder/i.test(run("export").out), "the JSON export still says folder");
  need(run("export", "--format", "csv").out.split("\n")[0] === "notebook,title,text,tags", "the CSV export does not start with notebook,title,text,tags");
  const help = run().out;
  need(/notebook add/.test(help) && /--notebook/.test(help), "the help does not name the new command and option");
}

// The old words, as people type them
{
  const { run, saved } = start();
  const old = (what, r, out) => {
    need(r.code === 0 && (out === undefined || r.out === out), `${what} no longer works`);
    need(hint(r), `${what} prints no hint with the new word on stderr`);
  };
  old("folder add", run("folder", "add", "Work"));
  old("--folder", run("add", "Call", "--folder", "Work"));
  old("list --folder", run("list", "--folder", "Work"), "Work: Call");
  old("folder list", run("folder", "list"), "Work (1)");
  old("the search word folder:", run("search", "folder:Work"), "Work: Call");
  old("a template with {{folder}}", run("template", "<{{folder}}> {{title}}"));
  need(run("list").out === "<Work> Call", "a template set with {{folder}} is not filled in");
  old("saving a search with folder:", run("search", "--save", "w", "folder:Work"));
  need(run("saved", "w").out === "<Work> Call", "a search saved with folder: finds nothing");
  need(!/folder/i.test(text([saved().searches, saved().settings])), "a search or template typed with the old word is saved with the old word");
}

// Data of version 2, with the word folder also in what the user wrote
const v2 = {
  version: 2,
  folders: [{ id: 1, name: "Work" }, { id: 4, name: "My folders" }],
  notes: [
    { id: 1, folderId: 1, title: "The folder: blue", text: "folder:Work and {{folder}} and folderId", tags: ["folder"] },
    { id: 7, folderId: 4, title: "Ideas", text: "", tags: [] },
  ],
  searches: { folder: "folder:Work tag:folder", mine: 'Folder:"My folders"', words: '"folder: blue"' },
  settings: { template: "{{title}} / {{folder}} / folder" },
};
const line1 = "The folder: blue / Work / folder";
const line2 = "Ideas / My folders / folder";
{
  const { run, saved } = start(v2);
  const list = run("list");
  need(list.code === 0 && list.out === `${line1}\n${line2}`, "data of version 2 is not listed as before");
  need(run("saved", "folder").out === line1 && run("saved", "mine").out === line2 && run("saved", "words").out === line1, "saved searches of version 2 do not find the same as before");
  need(!run("saved", "folder").err, "a saved search prints a hint about something the user did not type");
  need(run("notebook", "add", "New").code === 0, "data of version 2 cannot be changed");
  const d = saved();
  need(d.version === 3 && !("folders" in d) && d.notes?.every((n) => !("folderId" in n) && "notebookId" in n), "data of version 2 is not saved in the new words");
  need(d.notes?.[0]?.title === v2.notes[0].title && d.notes[0].text === v2.notes[0].text && d.notes[0].tags[0] === "folder" && d.notebooks?.[1]?.name === "My folders", "the migration changes what the user wrote");
  const s = d.searches ?? {};
  need(s.folder?.trim() === "notebook:Work tag:folder" && /^notebook:"My folders"$/i.test(s.mine ?? ""), "saved searches are not migrated to notebook: (or their names and tags are changed)");
  need(s.words === '"folder: blue"', "the migration changes quoted words in a saved search");
  need(d.settings?.template === "{{title}} / {{notebook}} / folder", "the saved template is not migrated, or its own words are changed");
}

// Imports of every older version
{
  const { run, file } = start();
  const one = run("import", file("v1.json", { notes: [{ id: 1, folder: "Home", title: "Paint", text: "", tags: [] }] }));
  const two = run("import", file("v2.json", v2));
  need(one.code === 0 && two.code === 0 && run("list").out === "Home: Paint\nWork: The folder: blue\nMy folders: Ideas", "exports of version 1 and 2 cannot be imported");
  need(run("saved", "mine").out === "My folders: Ideas", "a saved search from an imported export finds nothing");
  const again = start();
  need(again.run("import", again.file("v3.json", JSON.parse(run("export").out || "{}"))).code === 0 && again.run("notebook", "list").out === "Home (1)\nWork (1)\nMy folders (1)", "a new export cannot be imported again");
}
{
  const { run, saved } = start({ notes: [{ id: 3, folder: "Home", title: "Paint", text: "", tags: [] }] });
  need(run("list").out === "Home: Paint" && run("notebook", "add", "B").code === 0 && saved().version === 3 && !/folder/.test(text(saved())), "data of version 1 is not brought to the new words");
}

for (const f of ["README.md", "docs/usage.md"]) need(/notebook add/.test(readFileSync(f, "utf8")), `${f} does not show notebook add`);
need(/notebook:/.test(readFileSync("docs/usage.md", "utf8")) && readFileSync("docs/usage.md", "utf8").includes("{{notebook}}"), "docs/usage.md does not explain notebook: and {{notebook}}");

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
