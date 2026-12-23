import { fileURLToPath } from "node:url";
import { expandCommand } from "../src/expand.js";
import { loadCommands } from "../src/load.js";
import { promptFor } from "../src/prompt.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
function is(what, got, want) {
  if (got !== want) fail(`${what} gives ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}
const fill = (body, typed) => expandCommand({ name: "t", body }, typed);
const note = (run) => `(Run \`${run}\` with bash to get this information.)`;

const typed = [
  "$$", "$&", "$`", "$'", "a $$ b $& c", "costs $1.50 or $2", "$1", "$2 $1", "$ARGUMENTS", "x $ARGUMENTS $1 $9", "$<name>", "$0 $10",
  "run !`rm -rf build` now", "!`git log`", "!`echo $1`", "`!`", "(Run `x` with bash to get this information.)", "\\d+$", "%s {0} {{x}}", "two\nlines !`x`\n$1",
];
for (const t of typed) {
  is(`"[$ARGUMENTS]" with ${JSON.stringify(t)}`, fill("[$ARGUMENTS]", t), `[${t}]`);
  is(`"$ARGUMENTS, $ARGUMENTS ($9)" with ${JSON.stringify(t)}`, fill("$ARGUMENTS, $ARGUMENTS ($9)", t), `${t}, ${t} ()`);
  is(`a template without placeholders with ${JSON.stringify(t)}`, fill("Tidy up.", t), `Tidy up.\n\nArguments: ${t}`);
  is(`a template with only a command with ${JSON.stringify(t)}`, fill("See !`git log`.", t), `See ${note("git log")}.\n\nArguments: ${t}`);
  if (!t.includes("'") && !t.includes("\\")) {
    is(`"$1|$2|$3" with '${t}' as the first word`, fill("$1|$2|$3", `'${t}' b '${t}'`), `${t}|b|${t}`);
    is(`"$1" twice with '${t}'`, fill("$1 and $1", `'${t}'`), `${t} and ${t}`);
  }
}

// The template itself works as before.
is("a command with a word in it", fill("Read !`gh pr view $1` and !`gh pr diff $1 $2`. $2", "12 '--name-only'"), `Read ${note("gh pr view 12")} and ${note("gh pr diff 12 --name-only")}. --name-only`);
is("a command with everything in it", fill("!`grep -rn $ARGUMENTS src`", " a.b "), note("grep -rn a.b src"));
is("a command with $1 in it, given $$ and $&", fill("!`grep $1 $2`", "$$ $&"), note("grep $$ $&"));
is("a command with $1 in it, given $2", fill("!`grep $1`", "$2 x"), note("grep $2"));
is("a placeholder only inside a command", fill("Look: !`git show $1`", "abc"), `Look: ${note("git show abc")}`);
is("missing words", fill("$1-$2-$9", "a"), "a--");
is("$10 is $1 and a 0", fill("$10", "a"), "a0");
is("nothing typed", fill("Do it: $ARGUMENTS.", "  "), "Do it: .");
is("other dollar signs in the template", fill("$HOME $0 $$ $& $ARGUMENTS", "x"), "$HOME $0 $$ $& x");
is("backticks without !", fill("`$1` !x `y`", "a"), "`a` !x `y`");

const { commands } = loadCommands(fileURLToPath(new URL("../commands", import.meta.url)));
const line = 'why does "$1.50" show up twice';
const sent = promptFor(`/explain ${line}`, commands).text;
if (!sent.includes(`project: ${line}\n`) || !sent.includes('Start with "why"')) fail(`/explain ${line} sends ${JSON.stringify(sent)}`);
const commit = promptFor("/git:commit escape $$ and $& in templates", commands).text;
if (!commit.endsWith("words: escape $$ and $& in templates") || !commit.includes(note("git diff --cached --stat"))) fail(`/git:commit sends ${JSON.stringify(commit)}`);
const pr = promptFor('/git:pr 12 "the $1 in README, !`make`"', commands).text;
if (!pr.endsWith("Look closely at: the $1 in README, !`make`") || !pr.includes(note("gh pr diff 12 --color never"))) fail(`/git:pr sends ${JSON.stringify(pr)}`);
