import { list } from "./list.js";
import { restore } from "./restore.js";

const [command, folder, id] = process.argv.slice(2);
try {
  if (command === "list" && folder) for (const line of list(folder)) console.log(line);
  else if (command === "restore" && folder && id) process.stdout.write(restore(folder, id));
  else {
    console.error("usage: cli.js list <folder> | restore <folder> <id>");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
