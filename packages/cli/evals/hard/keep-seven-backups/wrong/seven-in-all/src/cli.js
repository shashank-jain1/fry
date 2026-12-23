import { list } from "./list.js";
import { prune } from "./prune.js";
import { restore } from "./restore.js";

const [command, folder, id] = process.argv.slice(2);
try {
  if (command === "list" && folder) for (const line of list(folder)) console.log(line);
  else if (command === "restore" && folder && id) process.stdout.write(restore(folder, id));
  else if (command === "prune" && folder) for (const gone of prune(folder)) console.log(`deleted ${gone}`);
  else {
    console.error("usage: cli.js list <folder> | prune <folder> | restore <folder> <id>");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
