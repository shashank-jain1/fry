import type { SkillInfo } from "../extensions/types.js";

/** Four habits as skills (Phase 12 §6): each loads when it fits, so the main prompt stays short. */
function habit(name: string, description: string, body: string): SkillInfo {
  return { name, description, dir: "", body, source: { scope: "builtin", origin: "builtin", file: "" } };
}

export const HABITS: readonly SkillInfo[] = [
  habit(
    "fix-a-bug",
    "How to fix a bug so that it stays fixed. Load before changing code because something behaves wrongly.",
    `1. Make it fail first: a test, or a command that shows the wrong behaviour. If you cannot, say so before you change anything.
2. Read back from the symptom to the first place where a value is wrong. Fix it there, not where it shows.
3. Look for the same mistake elsewhere: other callers, the second branch, the copy in another file.
4. Show the same test or command passing, then run the tests around it.
5. Keep the test. Change an existing test only when it asks for the wrong thing, and say so.`,
  ),
  habit(
    "add-a-feature",
    "How to add something new so that it fits the project. Load before adding an option, a command, a page or an API.",
    `1. Find the closest thing the project already has and read all of it: code, tests, documentation, where it is registered.
2. List the places it touches. The new one usually needs every one of them.
3. Follow its names, its error messages and its way of testing. Use the project's helpers instead of new ones.
4. Cover what goes wrong too: missing, empty and wrong input, the way the closest one does.
5. Run it as a user would, then run the tests.`,
  ),
  habit(
    "rename-or-change-signature",
    "How to rename something or change what a function takes or returns. Load before changing anything other code uses.",
    `1. List every use first, with grep: code, tests, documentation, configuration, strings, generated names. Write down how many.
2. Decide which uses mean this thing and which only share the word.
3. Change the definition, then every use on the list.
4. Search again. What is left must be on purpose.
5. Run the type checker or the build, then the tests.`,
  ),
  habit(
    "upgrade-a-dependency",
    "How to move to another version of a library, a tool or a language. Load before changing a version number.",
    `1. Note the version you have and the one you want.
2. Read the notes for every version between them: the changelog in the installed package or on the web. Do not rely on memory.
3. Search the project for each thing that changed.
4. Run the tests before the upgrade, so you know what already failed.
5. Upgrade, fix what changed, run the same tests, and compare.`,
  ),
];
