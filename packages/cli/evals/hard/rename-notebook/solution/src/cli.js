import { readFileSync } from "node:fs";
import { UserError } from "./errors.js";
import { exportAs } from "./export.js";
import { addNotebook, addNote, notebookByName, importData, removeNotebook } from "./notes.js";
import { currentWords, search } from "./search.js";
import { load, save } from "./store.js";
import { currentPlaceholders, render } from "./template.js";
import { upgrade } from "./migrations/index.js";

const HELP = `jotter <command>

  notebook add|remove <name>       make or remove a notebook
  notebook list                    list the notebooks
  add <title> --notebook <name>    add a note (--text, --tag)
  list [--notebook <name>]         list notes
  search [--save <name>] <words> search, or save a search
  saved <name>                   run a saved search
  template [<text>]              show or set how a note is printed
  export [--format json|csv]     print everything
  import <file>                  add what is in a JSON export
`;

const OPTIONS = new Set(["notebook", "folder", "text", "tag", "save", "format"]);

function parse(argv, renamed) {
  const words = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) {
      words.push(argv[i]);
      continue;
    }
    const name = argv[i].slice(2);
    if (!OPTIONS.has(name)) throw new UserError(`there is no option --${name}`);
    if (argv[i + 1] === undefined) throw new UserError(`--${name} needs a value`);
    if (name === "folder") renamed("--folder", "--notebook");
    options[name === "folder" ? "notebook" : name] = argv[++i];
  }
  return { words, options };
}

export function main(argv, env, out = console.log, err = console.error) {
  const path = env.JOTTER_DATA || "jotter.json";
  try {
    const renamed = (old, now) => err(`jotter: ${old} is now called ${now}; the old name goes away in the next major version`);
    const { words: [typed, ...words], options } = parse(argv, renamed);
    const command = typed === "folder" ? "notebook" : typed;
    if (command !== typed) renamed(typed, command);
    const data = load(path);
    const print = (notes) => notes.forEach((n) => out(render(data.settings.template, n, data)));
    if (command === "notebook" && words[0] === "list") {
      if (!data.notebooks.length) out("no notebooks yet");
      for (const f of data.notebooks) out(`${f.name} (${data.notes.filter((n) => n.notebookId === f.id).length})`);
    } else if (command === "notebook" && words[0] === "add" && words[1]) {
      addNotebook(data, words[1]);
      save(path, data);
      out(`added notebook "${words[1]}"`);
    } else if (command === "notebook" && words[0] === "remove" && words[1]) {
      removeNotebook(data, words[1]);
      save(path, data);
      out(`removed notebook "${words[1]}"`);
    } else if (command === "add" && words[0]) {
      if (!options.notebook) throw new UserError("say which notebook: --notebook <name>");
      addNote(data, { title: words[0], text: options.text, notebook: options.notebook, tags: options.tag ? [options.tag] : [] });
      save(path, data);
      out(`added "${words[0]}" to notebook "${options.notebook}"`);
    } else if (command === "list") {
      const id = options.notebook && notebookByName(data, options.notebook).id;
      print(data.notes.filter((n) => !id || n.notebookId === id));
    } else if (command === "search" && words.length) {
      const query = currentWords(words.join(" "));
      if (query !== words.join(" ")) renamed("folder:", "notebook:");
      const found = search(data, query);
      if (options.save) {
        data.searches[options.save] = query;
        save(path, data);
        out(`saved search "${options.save}"`);
      } else print(found);
    } else if (command === "saved" && words[0]) {
      if (!Object.hasOwn(data.searches, words[0])) throw new UserError(`there is no saved search "${words[0]}"`);
      print(search(data, data.searches[words[0]]));
    } else if (command === "template") {
      if (words[0]) {
        data.settings.template = currentPlaceholders(words[0]);
        if (data.settings.template !== words[0]) renamed("{{folder}}", "{{notebook}}");
        save(path, data);
      }
      out(data.settings.template);
    } else if (command === "export") {
      out(exportAs(data, options.format ?? "json"));
    } else if (command === "import" && words[0]) {
      const count = importData(data, upgrade(JSON.parse(readFileSync(words[0], "utf8"))));
      save(path, data);
      out(`imported ${count} notes`);
    } else {
      out(HELP);
      return command ? 2 : 0;
    }
    return 0;
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    err(`jotter: ${error.message}`);
    return 1;
  }
}
