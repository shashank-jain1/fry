#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("Usage: greet [--name <name>]\n\n  --name <name>   who to greet (default: world)\n  --help          show this help");
  process.exit(0);
}
const i = args.indexOf("--name");
const name = i >= 0 ? args[i + 1] : "world";
console.log(`Hello, ${name}!`);
