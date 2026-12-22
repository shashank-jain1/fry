# What comes next: the plan after 0.2.0

**Status:** plan, 22 Dec 2026. Of all this only one part is built, on the same day: Claude's models under Fry's own prompt and tools (finding 1). Each phase has its own document with the design, the tests and the "done when".

## The short version

Fry has a lot of features. What it lacks is **the flow between you and it while it works**, **proof that its work is right**, and **a measurement hard enough to show if a change helps**. So the order is:

| # | Phase | What you get | Size |
|---|---|---|---|
| 11 | [Working together](phase-11-working-together.md) | Messages land while it works, it can ask you questions, you approve plans, nothing you typed is lost | Medium |
| 12 | [Better code](phase-12-better-code.md) | A hard task set, checks after every edit, no "done" without proof | Large |
| 13 | [Tools](phase-13-tools.md) | Web search, a browser for testing pages, many edits in one call, scripts that call tools, cheaper output | Large |
| 14 | [Subagents](phase-14-subagents.md) | Background helpers you can see, message and stop, each in its own copy of the code | Medium |
| 15 | [Fry Live 2](phase-15-live-2.md) | Fewer steps, better recovery, routines it learns, corrections by voice in the middle of a task | Large |
| 16 | [What sets Fry apart](phase-16-what-sets-fry-apart.md) | The few things to be known for, built from the parts above | Mixed |

## What we found in Fry

These come from reading the code, not from memory.

1. **With Claude Code as the model, most of Fry's own abilities are missing.** Fry starts it with nine tools (`CLAUDE_LEAN_TOOLS` in `agents/discovery.ts`), and hands over only live control and the `pc` tool. So there are no subagents, no questions to the user, no memory tool, no schedule. **Solved on 22 Dec:** `agent/claude` now uses only Claude's models and sign-in, with Fry's prompt and all of Fry's tools. Other agents, and Claude Code as itself, are as described.
2. **A message typed while Claude Code works waits for the end of the turn.** In Fry's own loop it arrives at the next step (`session.ts`, `runTurn`). `runAgentTurn` has no such point.
3. **Esc throws waiting messages away.** `abort()` empties the queue. A crash loses them too, as they are not in the event log.
4. **The model cannot ask you anything.** There is no such tool. It guesses, or ends its turn with a question.
5. **Nothing checks "done".** The prompt asks the model to run the tests. No code looks at whether it did.
6. **Subagents block.** The main agent waits for each one, those that edit run one at a time, and all share one working folder.
7. **Our task set is too easy to steer by.** Fry and Claude Code both solve 10 of 10. It shows cost, not quality.
8. **Fry's own loop has never run with a real API model.** Every real run went through Claude Code.

## What the research says

| Finding | Source | What we do with it |
|---|---|---|
| With the same model, the harness moved success by about 2 points between tools, but cost by up to 5 times | [HarnessTax](https://arxiv.org/abs/2612.05657) | Do not promise "smarter than the others". Aim for cheaper, proven and easier to work with |
| Subagents in Codex cost 3 times as much on one benchmark, with no gain in success | same | Subagents only where work is truly separate (Phase 14) |
| Cutting tool output to 2,000 tokens saved 14 to 26% with the same success | same | Test a lower limit (Phase 13) |
| Compacting early made runs longer, dearer and less successful | same | Keep the threshold high |
| A written plan nearly doubled a small model's success, and made a large one about 30% cheaper | [Harness design study](https://arxiv.org/abs/2609.20804) | Plan by model size (Phase 12) |
| On the desktop, adding the accessibility tree to shell and screen gave 14% fewer steps; a short guide on which to use cut wrong calls from 19% to 6% | [Hybrid Computer Use](https://arxiv.org/abs/2610.41432) | Choose the route per app (Phase 15) |
| Most of a desktop agent's time is the model thinking, not clicking | [OSWorld-Human](https://arxiv.org/abs/2506.16042) | Fewer model calls beat faster clicks |

**Be careful with these.** Most are preprints with few runs. Parts were read through summaries. **Neither harness paper tested checking loops, diagnostics after edits, or edit formats**, so our ideas there are bets. Each gets a switch, and stays only if our own numbers support it.

## How others handle a message in the middle

- **Claude Code:** Enter queues it, and it goes in after the current tool calls. Another key sends it now and moves a running command to the background. Esc keeps waiting messages ([docs](https://code.claude.com/docs/en/interactive-mode)).
- **Codex:** Enter steers the current turn, Tab saves it for the next one. A steer does not stop a running command ([overview by a third party](https://www.memorylake.ai/en/blogs/codex-steer-vs-queue)).

Fry should match this first, then go further: questions that do not stop the work (Phase 11 §4).

## Rules for all of it

- **Same everywhere.** A feature counts as done when it works in the terminal, the browser, Telegram and by voice, and with Claude Code as the model as well as Fry's own loop. Where it cannot, Fry says so.
- **Off means off.** Every change to how the model works has a setting, so it can be compared with and without.
- **The prompt stays small and fixed.** System prompt and built-in tools stay under 3,000 tokens (PLAN.md §8).
- **Safety stays in code.** No new route goes around permissions, gates or the sandbox.

## Decisions

| Question | Answer |
|---|---|
| Who is Fry for first? | The owner, until there are good results. So features and daily use come before docs and promotion |
| An API key, with a spending limit? | Later. Until then everything is measured through the Claude sign-in; Fry's own loop with an API model stays unmeasured |
| When do we try a real microphone and a real Mac? | Open. Hey Fry has only heard recordings; Phase 15 builds on it |
| May others use the Claude sign-in through Fry? | Open. Anthropic does not let products route other people's plan logins through themselves. To settle before Fry is offered to others |
