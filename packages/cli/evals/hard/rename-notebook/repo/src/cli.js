import { readFileSync } from "node:fs";
import { UserError } from "./errors.js";
import { exportAs } from "./export.js";
import { addFolder, addNote, folderByName, importData, removeFolder } from "./notes.js";
import { search } from "./search.js";
import { load, save } from "./store.js";
import { render } from "./template.js";
import { upgrade } from "./migrations/index.js";

const HELP = `jotter <command>

  folder add|remove <name>       make or remove a folder
  folder list                    list the folders
  add <title> --folder <name>    add a note (--text, --tag)
  list [--folder <name>]         list notes
  search [--save <name>] <words> search, or save a search
  saved <name>                   run a saved search
  template [<text>]              show or set how a note is printed
  export [--format json|csv]     print everything
  import <file>                  add what is in a JSON export
`;

const OPTIONS = new Set(["folder", "text", "tag", "save", "format"]);

function parse(argv) {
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
    options[name] = argv[++i];
  }
  return { words, options };
}

export function main(argv, env, out = console.log, err = console.error) {
  const path = env.JOTTER_DATA || "jotter.json";
  try {
    const { words: [command, ...words], options } = parse(argv);
    const data = load(path);
    const print = (notes) => notes.forEach((n) => out(render(data.settings.template, n, data)));
    if (command === "folder" && words[0] === "list") {
      if (!data.folders.length) out("no folders yet");
      for (const f of data.folders) out(`${f.name} (${data.notes.filter((n) => n.folderId === f.id).length})`);
    } else if (command === "folder" && words[0] === "add" && words[1]) {
      addFolder(data, words[1]);
      save(path, data);
      out(`added folder "${words[1]}"`);
    } else if (command === "folder" && words[0] === "remove" && words[1]) {
      removeFolder(data, words[1]);
      save(path, data);
      out(`removed folder "${words[1]}"`);
    } else if (command === "add" && words[0]) {
      if (!options.folder) throw new UserError("say which folder: --folder <name>");
      addNote(data, { title: words[0], text: options.text, folder: options.folder, tags: options.tag ? [options.tag] : [] });
      save(path, data);
      out(`added "${words[0]}" to folder "${options.folder}"`);
    } else if (command === "list") {
      const id = options.folder && folderByName(data, options.folder).id;
      print(data.notes.filter((n) => !id || n.folderId === id));
    } else if (command === "search" && words.length) {
      const query = words.join(" ");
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
        data.settings.template = words[0];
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
