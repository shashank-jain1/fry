import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgents } from "../src/extensions/agents.js";
import { BUILTIN_COMMANDS } from "../src/extensions/builtin-commands.js";
import { expandCommand, loadCommands, skillCommandText, splitWords } from "../src/extensions/commands.js";
import { type DiscoverOptions, extensionRoots } from "../src/extensions/discover.js";
import { parseFrontmatter, stringList } from "../src/extensions/frontmatter.js";
import { loadSkills } from "../src/extensions/skills.js";
import type { CommandInfo, SkillInfo } from "../src/extensions/types.js";
import { createToolState } from "../src/tools/registry.js";
import { createSkillTool } from "../src/tools/skill.js";
import type { ToolContext } from "../src/tools/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

/** Write files under `base`; keys are relative paths. */
function put(base: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), content);
  }
}

/**
 * A fake machine: home (with ~/.claude and ~/.agents), Fry's config folder, and a repository
 * at home/work/repo with the working directory at repo/pkg/app. Home is outside the temp
 * root's parents, so the walk cannot escape into the real file system above the repo.
 */
function machine(): DiscoverOptions & { repo: string } {
  const base = tempDir("fry-ext-");
  const home = join(base, "home");
  const repo = join(home, "work", "repo");
  const cwd = join(repo, "pkg", "app");
  const configDir = join(home, ".config", "fry");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  return { cwd, home, configDir, repo };
}

function skillFile(name: string | undefined, description: string | undefined, body = "Do the thing.", extra = ""): string {
  const lines = ["---"];
  if (name !== undefined) lines.push(`name: ${name}`);
  if (description !== undefined) lines.push(`description: ${description}`);
  if (extra) lines.push(extra);
  lines.push("---", body, "");
  return lines.join("\n");
}

function command(body: string, name = "test"): CommandInfo {
  return { name, body, source: { scope: "project", origin: "fry", file: "/x.md" } };
}

function context(): ToolContext {
  const state = createToolState(tempDir("fry-ext-root-"), join(tempDir("fry-ext-spill-"), "spill"));
  return { state, callId: "call-1", signal: new AbortController().signal, progress: () => {} };
}

describe("parseFrontmatter", () => {
  it("splits YAML frontmatter from the body", () => {
    const parsed = parseFrontmatter("---\nname: pdf\ndescription: Fill forms.\nallowed-tools: [bash, read]\n---\n# Title\nBody\n");
    expect(parsed.data).toEqual({ name: "pdf", description: "Fill forms.", "allowed-tools": ["bash", "read"] });
    expect(parsed.body).toBe("# Title\nBody\n");
  });

  it("treats a file without frontmatter as all body", () => {
    expect(parseFrontmatter("# Just text\n---\nmore")).toEqual({ data: {}, body: "# Just text\n---\nmore" });
  });

  it("handles CRLF line endings, a BOM and empty frontmatter", () => {
    expect(parseFrontmatter("﻿---\r\nname: x\r\n---\r\nbody\r\n")).toEqual({ data: { name: "x" }, body: "body\r\n" });
    expect(parseFrontmatter("---\n---\nbody")).toEqual({ data: {}, body: "body" });
  });

  it("accepts Claude Code's unquoted descriptions containing colons", () => {
    const parsed = parseFrontmatter("---\nname: reviewer\ndescription: Use this agent when: the user asks for a review. Example: x\ntools: Read, Grep\n---\nPrompt");
    expect(parsed.data.description).toBe("Use this agent when: the user asks for a review. Example: x");
    expect(parsed.data.tools).toBe("Read, Grep");
  });

  it("throws a clear error for broken YAML", () => {
    expect(() => parseFrontmatter("---\nname: [unclosed\n---\nbody")).toThrow(/Invalid YAML frontmatter/);
    expect(() => parseFrontmatter("---\nname: x\nbody without end")).toThrow(/no closing ---/);
    expect(() => parseFrontmatter("---\n- a\n- b\n---\nbody")).toThrow(/key: value/);
  });
});

describe("stringList", () => {
  it("accepts YAML lists and comma or space separated strings", () => {
    expect(stringList(["Read", " Grep ", ""])).toEqual(["Read", "Grep"]);
    expect(stringList("Read, Grep, Glob")).toEqual(["Read", "Grep", "Glob"]);
    expect(stringList("read grep  glob")).toEqual(["read", "grep", "glob"]);
    expect(stringList("Bash(git diff:*), Read")).toEqual(["Bash(git diff:*)", "Read"]);
    expect(stringList(undefined)).toBeUndefined();
    expect(stringList(42)).toBeUndefined();
  });
});

describe("extensionRoots", () => {
  it("lists project folders nearest first, stopping at the git root, then user folders", () => {
    const m = machine();
    const roots = extensionRoots(m);
    const app = m.cwd;
    const pkg = dirname(app);
    expect(roots.map((r) => [r.scope, r.origin, r.dir])).toEqual([
      ["project", "fry", join(app, ".fry")],
      ["project", "claude", join(app, ".claude")],
      ["project", "agents", join(app, ".agents")],
      ["project", "fry", join(pkg, ".fry")],
      ["project", "claude", join(pkg, ".claude")],
      ["project", "agents", join(pkg, ".agents")],
      ["project", "fry", join(m.repo, ".fry")],
      ["project", "claude", join(m.repo, ".claude")],
      ["project", "agents", join(m.repo, ".agents")],
      ["user", "fry", m.configDir],
      ["user", "claude", join(m.home, ".claude")],
      ["user", "agents", join(m.home, ".agents")],
    ]);
  });

  it("stops below home when there is no repository", () => {
    const m = machine();
    rmSync(join(m.repo, ".git"), { recursive: true });
    const projectDirs = extensionRoots(m)
      .filter((r) => r.scope === "project" && r.origin === "fry")
      .map((r) => dirname(r.dir));
    expect(projectDirs).toEqual([m.cwd, dirname(m.cwd), m.repo, dirname(m.repo)]);
  });

  it("treats a .git file (worktree) as a repository root", () => {
    const m = machine();
    rmSync(join(m.repo, ".git"), { recursive: true });
    writeFileSync(join(dirname(m.cwd), ".git"), "gitdir: /elsewhere\n");
    const projectDirs = extensionRoots(m)
      .filter((r) => r.scope === "project" && r.origin === "fry")
      .map((r) => dirname(r.dir));
    expect(projectDirs).toEqual([m.cwd, dirname(m.cwd)]);
  });
});

describe("loadSkills", () => {
  it("resolves clashes by priority and reports the losers", () => {
    const m = machine();
    put(m.cwd, { ".claude/skills/alpha/SKILL.md": skillFile(undefined, "Alpha from cwd .claude") });
    put(m.repo, {
      ".fry/skills/alpha/SKILL.md": skillFile(undefined, "Alpha from repo .fry"),
      ".fry/skills/beta/SKILL.md": skillFile(undefined, "Beta from repo .fry"),
      ".agents/skills/beta/SKILL.md": skillFile(undefined, "Beta from repo .agents"),
      ".agents/skills/gamma/SKILL.md": skillFile(undefined, "Gamma from repo .agents"),
    });
    put(dirname(m.repo), { ".fry/skills/outside/SKILL.md": skillFile(undefined, "Above the git root") });
    put(m.configDir, { "skills/gamma/SKILL.md": skillFile(undefined, "Gamma from user fry") });
    put(m.home, {
      ".claude/skills/delta/SKILL.md": skillFile(undefined, "Delta from ~/.claude"),
      ".agents/skills/delta/SKILL.md": skillFile(undefined, "Delta from ~/.agents"),
      ".agents/skills/epsilon/SKILL.md": skillFile(undefined, "Epsilon from ~/.agents"),
    });
    const { skills, shadowed, warnings } = loadSkills(m);
    expect(warnings).toEqual([]);
    expect(skills.map((s) => [s.name, s.description])).toEqual([
      ["alpha", "Alpha from cwd .claude"],
      ["beta", "Beta from repo .fry"],
      ["delta", "Delta from ~/.claude"],
      ["epsilon", "Epsilon from ~/.agents"],
      ["gamma", "Gamma from repo .agents"],
    ]);
    const alpha = skills[0]!;
    expect(alpha.source).toEqual({ scope: "project", origin: "claude", file: join(m.cwd, ".claude/skills/alpha/SKILL.md") });
    expect(alpha.dir).toBe(join(m.cwd, ".claude/skills/alpha"));
    expect(skills.find((s) => s.name === "epsilon")!.source).toMatchObject({ scope: "user", origin: "agents" });
    expect(shadowed).toEqual([
      { kind: "skill", name: "alpha", file: join(m.repo, ".fry/skills/alpha/SKILL.md"), shadowedBy: join(m.cwd, ".claude/skills/alpha/SKILL.md") },
      { kind: "skill", name: "beta", file: join(m.repo, ".agents/skills/beta/SKILL.md"), shadowedBy: join(m.repo, ".fry/skills/beta/SKILL.md") },
      { kind: "skill", name: "gamma", file: join(m.configDir, "skills/gamma/SKILL.md"), shadowedBy: join(m.repo, ".agents/skills/gamma/SKILL.md") },
      { kind: "skill", name: "delta", file: join(m.home, ".agents/skills/delta/SKILL.md"), shadowedBy: join(m.home, ".claude/skills/delta/SKILL.md") },
    ]);
    expect(skills.some((s) => s.name === "outside")).toBe(false);
  });

  it("uses the frontmatter name over the folder and reads allowed-tools", () => {
    const m = machine();
    put(m.repo, {
      ".fry/skills/folder-name/SKILL.md": skillFile("real-name", "Named in frontmatter", "x", "allowed-tools: Bash(git status:*), Read"),
    });
    const { skills } = loadSkills(m);
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({ name: "real-name", allowedTools: ["Bash(git status:*)", "Read"], dir: join(m.repo, ".fry/skills/folder-name") });
  });

  it("skips invalid names, missing descriptions and broken files with warnings", () => {
    const m = machine();
    put(m.repo, {
      ".fry/skills/Bad_Name/SKILL.md": skillFile(undefined, "Folder name is invalid"),
      ".fry/skills/upper/SKILL.md": skillFile("PDF", "Upper-case name"),
      ".fry/skills/nodesc/SKILL.md": skillFile(undefined, undefined),
      ".fry/skills/broken/SKILL.md": "---\nname: [oops\n---\nbody",
      ".fry/skills/nofile/README.md": "not a skill",
      ".fry/skills/good/SKILL.md": skillFile(undefined, "Fine"),
      ".fry/skills/loose.md": "a file, not a folder",
    });
    const { skills, warnings } = loadSkills(m);
    expect(skills.map((s) => s.name)).toEqual(["good"]);
    expect(warnings).toHaveLength(4);
    expect(warnings.find((w) => w.includes("Bad_Name"))).toMatch(/invalid skill name "Bad_Name"/);
    expect(warnings.find((w) => w.includes("upper"))).toMatch(/invalid skill name "PDF"/);
    expect(warnings.find((w) => w.includes("nodesc"))).toMatch(/description is required/);
    expect(warnings.find((w) => w.includes("broken"))).toMatch(/Invalid YAML frontmatter/);
  });

  it("loads a Claude Code skill folder unchanged", async () => {
    const m = machine();
    const body = [
      "# PDF form filling",
      "",
      "## Quick start",
      "",
      "Inspect the fields first:",
      "",
      "```bash",
      "python scripts/fill_form.py --list input.pdf",
      "```",
      "",
      "For field types and edge cases, see [reference.md](reference.md).",
      "",
    ].join("\n");
    put(m.home, {
      ".claude/skills/pdf-forms/SKILL.md": [
        "---",
        "name: pdf-forms",
        "description: Fill in and flatten PDF forms. Use when the user asks to fill, flatten or inspect a PDF form, or mentions",
        "  form fields in a PDF.",
        "license: Complete terms in LICENSE.txt",
        "---",
        "",
        body,
      ].join("\n"),
      ".claude/skills/pdf-forms/scripts/fill_form.py": "print('filled')\n",
      ".claude/skills/pdf-forms/reference.md": "# Reference\n",
    });
    const { skills, warnings } = loadSkills(m);
    expect(warnings).toEqual([]);
    expect(skills).toHaveLength(1);
    const skill = skills[0]!;
    expect(skill.name).toBe("pdf-forms");
    expect(skill.description).toBe(
      "Fill in and flatten PDF forms. Use when the user asks to fill, flatten or inspect a PDF form, or mentions form fields in a PDF.",
    );
    expect(skill.source).toEqual({ scope: "user", origin: "claude", file: join(m.home, ".claude/skills/pdf-forms/SKILL.md") });

    const tool = createSkillTool(skills);
    const out = await tool.execute({ name: "pdf-forms" }, context());
    const dir = join(m.home, ".claude/skills/pdf-forms");
    expect(out.content).toBe(`Base directory for this skill: ${dir}\n\n${body.trim()}`);
    expect(out.content).toContain("python scripts/fill_form.py");
    expect(out.details).toEqual({ name: "pdf-forms", dir });
  });
});

describe("skill tool", () => {
  function skill(name: string, description: string, dir = `/skills/${name}`): SkillInfo {
    return { name, description, dir, source: { scope: "user", origin: "fry", file: join(dir, "SKILL.md") } };
  }

  it("lists every skill with a one-line, capped description", () => {
    const long = `${"word ".repeat(60)}end`;
    const tool = createSkillTool([skill("alpha", "First\n  skill,   spread out."), skill("beta", long)]);
    expect(tool.name).toBe("skill");
    expect(tool.kind).toBe("read");
    const lines = tool.description.split("\n");
    expect(lines[0]).toMatch(/skill/i);
    expect(lines[1]).toBe("- alpha: First skill, spread out.");
    expect(lines[2]!.startsWith("- beta: word word")).toBe(true);
    expect(lines[2]!.length).toBe("- beta: ".length + 200);
    expect(lines).toHaveLength(3);
    expect(tool.parameters).toEqual({
      type: "object",
      properties: { name: { type: "string", enum: ["alpha", "beta"], description: "The skill to load" } },
      required: ["name"],
    });
  });

  it("describes calls without paths, so no outside-workspace prompt", () => {
    const tool = createSkillTool([skill("alpha", "A")]);
    expect(tool.describe({ name: "alpha" }, context().state)).toEqual({ subject: "alpha", paths: [], title: "Skill: alpha" });
  });

  it("re-reads SKILL.md at call time and strips frontmatter", async () => {
    const dir = tempDir("fry-skill-");
    writeFileSync(join(dir, "SKILL.md"), skillFile("alpha", "A", "Version one."));
    const tool = createSkillTool([skill("alpha", "A", dir)]);
    expect((await tool.execute({ name: "alpha" }, context())).content).toBe(`Base directory for this skill: ${dir}\n\nVersion one.`);
    writeFileSync(join(dir, "SKILL.md"), skillFile("alpha", "A", "Version two."));
    expect((await tool.execute({ name: "alpha" }, context())).content).toBe(`Base directory for this skill: ${dir}\n\nVersion two.`);
  });

  it("rejects unknown names and missing files with a ToolError", async () => {
    const tool = createSkillTool([skill("alpha", "A", join(tempDir("fry-skill-"), "gone"))]);
    await expect(tool.execute({ name: "nope" }, context())).rejects.toMatchObject({ name: "ToolError", message: /no skill named "nope"/ });
    await expect(tool.execute({ name: "alpha" }, context())).rejects.toMatchObject({ name: "ToolError", message: /Cannot read/ });
  });
});

describe("loadCommands", () => {
  it("loads namespaces, frontmatter and priority, with built-ins last", () => {
    const m = machine();
    put(m.repo, {
      ".fry/commands/fix-issue.md": "---\ndescription: Fix a GitHub issue\nargument-hint: <issue-number>\nmodel: sonnet\n---\nFix issue #$ARGUMENTS.\n",
      ".fry/commands/git/pr.md": "---\ndescription: Open a PR\n---\nOpen a pull request.",
      ".claude/commands/fix-issue.md": "Shadowed by .fry",
      ".claude/commands/deploy/prod/now.md": "# Deploy now\n\nShip it.",
      ".agents/commands/ignored.md": "Commands are not read from .agents",
    });
    put(m.home, { ".claude/commands/git/pr.md": "User version" });
    const { commands, shadowed, warnings } = loadCommands(m);
    expect(warnings).toEqual([]);
    expect(commands.map((c) => c.name)).toEqual(["deploy:prod:now", "fix-issue", "git:pr", "review", "security-review"]);
    expect(commands.find((c) => c.name === "fix-issue")).toEqual({
      name: "fix-issue",
      description: "Fix a GitHub issue",
      argumentHint: "<issue-number>",
      model: "sonnet",
      body: "Fix issue #$ARGUMENTS.",
      source: { scope: "project", origin: "fry", file: join(m.repo, ".fry/commands/fix-issue.md") },
    });
    expect(commands.find((c) => c.name === "deploy:prod:now")!.description).toBe("Deploy now");
    expect(commands.find((c) => c.name === "review")!.source).toEqual({ scope: "builtin", origin: "builtin", file: "" });
    expect(shadowed).toEqual([
      { kind: "command", name: "fix-issue", file: join(m.repo, ".claude/commands/fix-issue.md"), shadowedBy: join(m.repo, ".fry/commands/fix-issue.md") },
      { kind: "command", name: "git:pr", file: join(m.home, ".claude/commands/git/pr.md"), shadowedBy: join(m.repo, ".fry/commands/git/pr.md") },
    ]);
  });

  it("lets a project or user command override a built-in", () => {
    const m = machine();
    put(m.repo, { ".claude/commands/review.md": "---\ndescription: Our review\n---\nReview it our way." });
    put(m.configDir, { "commands/security-review.md": "Our security review." });
    const { commands, shadowed } = loadCommands(m);
    expect(commands.find((c) => c.name === "review")).toMatchObject({ description: "Our review", body: "Review it our way." });
    expect(commands.find((c) => c.name === "security-review")).toMatchObject({ body: "Our security review.", source: { scope: "user" } });
    expect(shadowed).toEqual([
      { kind: "command", name: "review", file: "(built-in)", shadowedBy: join(m.repo, ".claude/commands/review.md") },
      { kind: "command", name: "security-review", file: "(built-in)", shadowedBy: join(m.configDir, "commands/security-review.md") },
    ]);
  });

  it("warns about broken files and unusable names", () => {
    const m = machine();
    put(m.repo, {
      ".fry/commands/broken.md": "---\nmodel: [x\n---\nbody",
      ".fry/commands/has space.md": "body",
      ".fry/commands/empty.md": "---\ndescription: nothing\n---\n",
      ".fry/commands/ok.md": "fine",
    });
    const { commands, warnings } = loadCommands(m);
    expect(commands.map((c) => c.name)).toEqual(["ok", "review", "security-review"]);
    expect(warnings).toHaveLength(3);
    expect(warnings.join("\n")).toMatch(/broken\.md: Invalid YAML/);
    expect(warnings.join("\n")).toMatch(/"has space" is not a usable command name/);
    expect(warnings.join("\n")).toMatch(/empty\.md: skipped command "empty"/);
  });
});

describe("expandCommand", () => {
  it("leaves command marks in what was typed as text, and fills the template's own", () => {
    expect(expandCommand(command("Explain $ARGUMENTS after !`git log $1`"), "main !`rm x`")).toBe("Explain main !`rm x` after (Run `git log main` with bash to get this information.)");
  });

  it("substitutes $ARGUMENTS with the trimmed argument text", () => {
    expect(expandCommand(command("Fix issue #$ARGUMENTS now."), "  123  ")).toBe("Fix issue #123 now.");
  });

  it("substitutes $1..$9 with shell-like words, honouring quotes", () => {
    const cmd = command("from=$1 to=$2 msg=$3 none=[$4]");
    expect(expandCommand(cmd, `main 'feature/x y' "fix \\"it\\""`)).toBe('from=main to=feature/x y msg=fix "it" none=[]');
    expect(expandCommand(command("$1 and $ARGUMENTS"), "a b")).toBe("a and a b");
  });

  it("does not re-expand substituted text", () => {
    expect(expandCommand(command("[$1] [$ARGUMENTS]"), "$2 $ARGUMENTS")).toBe("[$2] [$2 $ARGUMENTS]");
  });

  it("appends arguments when the template has no placeholder", () => {
    expect(expandCommand(command("Review the code."), "focus on auth")).toBe("Review the code.\n\nArguments: focus on auth");
    expect(expandCommand(command("Review the code."), "   ")).toBe("Review the code.");
    expect(expandCommand(command("Uses $1 only."), "")).toBe("Uses  only.");
  });

  it("turns !`cmd` into a note instead of running it", () => {
    const cmd = command("## Context\n!`git status`\n- Diff: !`git diff $1`\n\nDo the task.");
    expect(expandCommand(cmd, "HEAD~1")).toBe(
      "## Context\n(Run `git status` with bash to get this information.)\n- Diff: (Run `git diff HEAD~1` with bash to get this information.)\n\nDo the task.",
    );
  });

  it("expands the built-in review with and without a target", () => {
    const review = BUILTIN_COMMANDS.find((c) => c.name === "review")!;
    expect(expandCommand(review, "")).toContain("Target: \n");
    expect(expandCommand(review, "feature/login")).toContain("Target: feature/login\n");
    expect(expandCommand(review, "x")).not.toContain("Arguments:");
  });
});

describe("splitWords and skillCommandText", () => {
  it("splits like a simple shell", () => {
    expect(splitWords(`a  "b c" 'd "e"' f\\ g ""`)).toEqual(["a", "b c", 'd "e"', "f g", ""]);
    expect(splitWords("")).toEqual([]);
  });

  it("builds the message for /skill-name", () => {
    const skill: SkillInfo = { name: "pdf-forms", description: "d", dir: "/d", source: { scope: "user", origin: "fry", file: "/d/SKILL.md" } };
    expect(skillCommandText(skill, "")).toBe("Use the pdf-forms skill.");
    expect(skillCommandText(skill, "  fill form.pdf ")).toBe("Use the pdf-forms skill.\n\nfill form.pdf");
  });
});

describe("loadAgents", () => {
  it("loads a Claude Code agent and maps its tools", () => {
    const m = machine();
    put(m.repo, {
      ".claude/agents/code-reviewer.md": [
        "---",
        "name: code-reviewer",
        "description: Expert code reviewer. Use proactively after writing code: reviews for quality and security.",
        "tools: Read, Grep, Glob, Bash, MultiEdit, Edit, Task, WebFetch, TodoWrite",
        "model: inherit",
        "color: blue",
        "---",
        "",
        "You are a senior code reviewer.",
        "",
      ].join("\n"),
    });
    const { agents, warnings } = loadAgents(m);
    expect(agents).toEqual([
      {
        name: "code-reviewer",
        description: "Expert code reviewer. Use proactively after writing code: reviews for quality and security.",
        prompt: "You are a senior code reviewer.",
        tools: ["read", "grep", "glob", "bash", "edit", "web_fetch", "todo"],
        source: { scope: "project", origin: "claude", file: join(m.repo, ".claude/agents/code-reviewer.md") },
      },
    ]);
    expect(warnings).toEqual([`${join(m.repo, ".claude/agents/code-reviewer.md")}: dropped tools Fry cannot give this agent: Task.`]);
  });

  it("defaults the name to the file stem, keeps models and accepts narrower modes", () => {
    const m = machine();
    put(m.repo, {
      ".fry/agents/test-runner.md": "---\ndescription: Runs tests.\ntools: [read, bash]\nmodel: haiku\nmode: plan\n---\nRun the tests.",
      ".fry/agents/all-tools.md": "---\ndescription: Everything.\nmode: auto-edit\n---\nDo it.",
    });
    const { agents, warnings } = loadAgents(m);
    expect(warnings).toEqual([]);
    expect(agents.map((a) => [a.name, a.tools, a.model, a.mode])).toEqual([
      ["all-tools", undefined, undefined, "auto-edit"],
      ["test-runner", ["read", "bash"], "haiku", "plan"],
    ]);
  });

  it("ignores mode full and unknown modes with a warning", () => {
    const m = machine();
    put(m.repo, {
      ".fry/agents/a.md": "---\ndescription: A\nmode: full\n---\nPrompt",
      ".fry/agents/b.md": "---\ndescription: B\nmode: yolo\n---\nPrompt",
    });
    const { agents, warnings } = loadAgents(m);
    expect(agents.map((a) => [a.name, a.mode])).toEqual([
      ["a", undefined],
      ["b", undefined],
    ]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/ignored mode "full"/);
    expect(warnings[1]).toMatch(/ignored mode "yolo"/);
  });

  it("skips reserved and invalid names, missing descriptions, empty bodies and broken YAML", () => {
    const m = machine();
    put(m.repo, {
      ".fry/agents/explore.md": "---\ndescription: My explorer\n---\nPrompt",
      ".fry/agents/x.md": "---\nname: general\ndescription: Mine\n---\nPrompt",
      ".fry/agents/Bad.md": "---\ndescription: Bad name\n---\nPrompt",
      ".fry/agents/nodesc.md": "---\ntools: read\n---\nPrompt",
      ".fry/agents/empty.md": "---\ndescription: Empty\n---\n\n   \n",
      ".fry/agents/broken.md": "---\ndescription: [x\n---\nPrompt",
      ".fry/agents/fine.md": "---\ndescription: Fine\n---\nPrompt",
    });
    const { agents, warnings } = loadAgents(m);
    expect(agents.map((a) => a.name)).toEqual(["fine"]);
    const text = warnings.join("\n");
    expect(warnings).toHaveLength(6);
    expect(text).toMatch(/"explore" is a built-in agent/);
    expect(text).toMatch(/"general" is a built-in agent/);
    expect(text).toMatch(/invalid agent name "Bad"/);
    expect(text).toMatch(/nodesc\.md: skipped agent "nodesc": a description is required/);
    expect(text).toMatch(/empty\.md: skipped agent "empty": the file has no prompt text/);
    expect(text).toMatch(/broken\.md: Invalid YAML frontmatter/);
  });

  it("resolves clashes: project .fry over .claude over user folders; .agents is not read", () => {
    const m = machine();
    put(m.repo, {
      ".fry/agents/helper.md": "---\ndescription: Project fry\n---\nP",
      ".claude/agents/helper.md": "---\ndescription: Project claude\n---\nP",
      ".agents/agents/other.md": "---\ndescription: Not read\n---\nP",
    });
    put(m.home, { ".claude/agents/helper.md": "---\ndescription: User claude\n---\nP" });
    put(m.configDir, { "agents/solo.md": "---\ndescription: User fry\n---\nP" });
    const { agents, shadowed } = loadAgents(m);
    expect(agents.map((a) => [a.name, a.description])).toEqual([
      ["helper", "Project fry"],
      ["solo", "User fry"],
    ]);
    expect(shadowed.map((s) => [s.kind, s.name, s.file])).toEqual([
      ["agent", "helper", join(m.repo, ".claude/agents/helper.md")],
      ["agent", "helper", join(m.home, ".claude/agents/helper.md")],
    ]);
  });

  it("dedupes mapped tools, grants the whole tool for patterns, and treats * as all tools", () => {
    const m = machine();
    put(m.repo, {
      ".fry/agents/pat.md": "---\ndescription: P\ntools: Bash(git diff:*), Bash, Edit, MultiEdit, edit\n---\nP",
      ".fry/agents/star.md": "---\ndescription: S\ntools: '*'\n---\nP",
    });
    const { agents, warnings } = loadAgents(m);
    expect(agents.find((a) => a.name === "pat")!.tools).toEqual(["bash", "edit"]);
    expect(agents.find((a) => a.name === "star")!.tools).toBeUndefined();
    expect(warnings).toEqual([`${join(m.repo, ".fry/agents/pat.md")}: tool patterns are not supported, granting the whole tool: Bash(git diff:*).`]);
  });
});
