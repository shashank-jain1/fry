import type { CommandInfo, ExtensionSource } from "./types.js";

const BUILTIN: ExtensionSource = { scope: "builtin", origin: "builtin", file: "" };

const REVIEW = `Review code changes and report real problems.

## What to review

Target: $ARGUMENTS

- If the target is empty, review the uncommitted changes: run \`git status\` and \`git diff HEAD\` (staged and unstaged together). Include untracked files that \`git status\` lists; read them in full.
- If the target is a branch, find its base with \`git merge-base <base> <branch>\` (the base is usually main or master; check \`git branch -a\` if unsure) and review \`git diff <merge-base>...<branch>\`.
- If the target is a pull request number or URL, fetch it with \`gh pr diff <n>\` and \`gh pr view <n>\` when \`gh\` is available. If it is not, say so and ask for the branch name instead.
- If the target is a commit or a range (\`abc123\`, \`a..b\`), review \`git show <commit>\` or \`git diff <range>\`.

If there is nothing to review, say so and stop.

## How to review

1. Read the whole diff first to understand what the change is meant to do. Use the commit messages or PR description when there are any.
2. For each changed file, read the surrounding code, not just the hunk: the full function, its callers, and the types and tests it touches. Most real bugs are in how a change meets code it did not touch.
3. Check the change against its intent. Look for: wrong conditions and off-by-one errors, unhandled null/undefined/empty cases, errors swallowed or thrown where callers do not expect them, broken invariants, races and ordering problems, resource leaks, changed behaviour for existing callers, missing updates to other places that must change together, and tests that do not test what they claim.
4. Before reporting a bug, confirm it: trace the code path that triggers it. If you can run a quick check (a test, a type check, a small script) without changing files, do. Drop anything you cannot back with a concrete scenario.

Do not edit files. This is a review, not a fix.

## Report

Order findings by importance, in three sections, and leave out empty sections:

1. **Bugs**: things that are wrong. For each: \`file:line\`, what is wrong, and a concrete failure scenario (the input or sequence of events and what happens). Suggest a fix in a sentence or a short snippet.
2. **Design risks**: things that work today but are fragile, surprising or likely to break: missing error handling at a boundary, a hidden coupling, a performance cliff, an API that is easy to misuse.
3. **Nits**: small, clearly worthwhile improvements, at most a few.

Do not comment on formatting, naming taste or style that a linter would catch, and do not pad the report with praise or restate what the diff does. If you find nothing wrong, say plainly that the change looks correct and mention anything you could not check.`;

const SECURITY_REVIEW = `Review code changes for security vulnerabilities.

## What to review

Target: $ARGUMENTS

- If the target is empty, review the uncommitted changes: run \`git status\` and \`git diff HEAD\` (staged and unstaged together). Include untracked files that \`git status\` lists; read them in full.
- If the target is a branch, find its base with \`git merge-base <base> <branch>\` (the base is usually main or master) and review \`git diff <merge-base>...<branch>\`.
- If the target is a pull request number or URL, fetch it with \`gh pr diff <n>\` and \`gh pr view <n>\` when \`gh\` is available. If it is not, say so and ask for the branch name instead.
- If the target is a commit or a range, review \`git show <commit>\` or \`git diff <range>\`.

If there is nothing to review, say so and stop.

## How to review

1. Read the whole diff, then read the surrounding code of every changed file: where its inputs come from and where its outputs go. A vulnerability needs a path from something an attacker controls to something that matters.
2. Look in particular for:
   - **Injection**: SQL, NoSQL, LDAP, template, header and log injection; HTML or JavaScript reaching a page without escaping (XSS).
   - **Command execution**: shell commands built from input, \`eval\` and its relatives, dynamic \`require\`/\`import\` of input-controlled paths, arguments that can start with \`-\`.
   - **Path traversal**: file paths built from input without resolving and checking them against an allowed root; archive extraction; symbolic links.
   - **Authentication and authorization**: missing or bypassable checks, checks done on the client only, insecure direct object references, privilege changes, session and token handling, timing-unsafe comparisons of secrets.
   - **Secrets**: keys, tokens or passwords committed in code or config, written to logs or error messages, or sent to third parties.
   - **Unsafe deserialization**: untrusted data passed to pickle, YAML loaders that construct objects, Java/PHP/.NET deserializers, or object merges open to prototype pollution.
   - **SSRF**: server-side requests to URLs or hosts taken from input, including redirects and internal addresses.
   - **Cryptography**: weak or home-made algorithms, predictable randomness for security values, disabled certificate checks.
3. For each candidate, trace the exploit path: who controls the input, how it reaches the sink, and what checks it passes on the way. Check whether a framework or an earlier layer already neutralises it. Keep only findings with a plausible exploit path; drop theoretical issues and generic hardening advice.

Do not edit files and do not run anything that touches the network or production systems.

## Report

List findings from most to least severe. For each:

- **Severity**: critical, high, medium or low, judged by impact and how easy the path is to reach.
- **Location**: \`file:line\`.
- **Issue**: the vulnerability class and what is wrong.
- **Exploit scenario**: concretely, what an attacker sends or does and what they gain.
- **Fix**: the specific change that closes it.

If you find no vulnerabilities with a plausible exploit path, say so plainly, and list any areas you could not verify (for example code outside the diff that you could not see).`;

/** Commands shipped with Fry. They have the lowest priority: any user or project command of the same name wins. */
export const BUILTIN_COMMANDS: readonly CommandInfo[] = [
  {
    name: "review",
    description: "Review uncommitted changes, or a branch, PR or commit range, for bugs",
    argumentHint: "[branch | PR | commit range]",
    body: REVIEW,
    source: BUILTIN,
  },
  {
    name: "security-review",
    description: "Review uncommitted changes, or a branch, PR or commit range, for security vulnerabilities",
    argumentHint: "[branch | PR | commit range]",
    body: SECURITY_REVIEW,
    source: BUILTIN,
  },
];
