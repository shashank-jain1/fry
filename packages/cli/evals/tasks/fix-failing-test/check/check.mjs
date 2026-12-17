import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const hash = createHash("sha256").update(readFileSync("stats.test.js")).digest("hex");
if (hash !== "4a20c74a26fe69df16dfb6206541508613c4078e82546907c830cf9a1697db34") { console.error("the test file was changed"); process.exit(1); }
execSync("node --test", { stdio: "inherit" });
