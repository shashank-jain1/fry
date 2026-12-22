# Phase 11 — Working together

**Status:** built, 22 Dec 2026. What was tested and what is left: §12 and §13.

**Goal:** you can talk to Fry at any time, and it reacts sensibly. It asks when it truly needs you, keeps going when it does not, and never loses what you typed.

**Depends on:** Phase 1 (loop, approvals), Phase 4 (agent backends), Phase 5 (Telegram), Phase 10 (voice).

---

## 1. Today

| Situation | What happens now |
|---|---|
| You type while it works, Fry's own loop | Goes in at the next step, as a plain user message |
| The same with Claude Code or another agent | Waits until the whole turn is over |
| You press Esc with messages waiting | They are gone |
| Fry crashes with messages waiting | They are gone: `turn.queued` is shown but not logged |
| A command runs for ten minutes | Your message waits for it |
| The model is unsure | It guesses, or stops and asks in its reply |
| An approval waits and you are away | It waits where the session is open. Only a session started in Telegram asks on the phone |
| An MCP server asks for input | Refused (`mcp/manager.ts`) |

## 2. The inbox

One list per session, kept in the event log. Three ways to deliver:

| Kind | When it arrives | Key in the terminal (all can be changed) |
|---|---|---|
| **Steer** (default) | At the next step of this turn | Enter |
| **Next** | As the next turn | Alt+N, or `/next <text>` (Alt+Enter is a new line today) |
| **Now** | At once: the model's reply is cut short, a running command moves to the background | `/now`, and a button in the GUI |

- **New events:** `inbox.added`, `inbox.edited`, `inbox.removed`, `inbox.delivered`. After a crash, resuming shows what still waits and asks before sending it.
- **Up arrow** in an empty input takes the last waiting message back for editing.
- **Esc** stops the work and puts waiting messages back in the input. Nothing is sent that you did not see. By voice and in chat, "stop" drops them, and says so.
- **The model is told what it is.** A steer is wrapped in a short note: *the user sent this while you were working; adjust, and carry on unless it says to stop.* Without it, models often drop the first task.
- **The order holds.** A steer never goes between a tool call and its result.

### A long command

`bash` writes to a file from the start, as background jobs do now. "Now" then only has to stop waiting: the call returns "moved to the background as job3", and the job goes on. Its approval and sandbox stay as they were.

### Other agents

`AgentBackendSession` gets `steer?(content): Promise<boolean>`.

- **Claude Code:** Fry already keeps its input open (`claude-code.ts`, `send`). **First a spike:** does a second message sent mid-turn arrive in the same turn, and does the turn end once or twice? Fry counts on one result per prompt today.
- **ACP agents:** no way to add to a running prompt that we know of. Fry offers "now" (cancel, then continue with your message and a line on what was done) or "next", and says which.

## 3. Questions: `ask_user`

```ts
ask_user({
  questions: [{                    // 1 to 3
    question: string,
    why?: string,                  // what depends on it
    options: { label, detail? }[], // 2 to 4, the recommended one first
    multiple?: boolean,
  }],
  assume?: string,                 // §4
})
```

A free answer is always possible, and so is "you decide".

| Where | How it looks |
|---|---|
| Terminal, browser | A card above the input, with number keys |
| Telegram | Buttons |
| Voice | Read aloud, at most three options; the answer is matched to one, and repeated back if unsure |
| VS Code | A choice list, if the client can; otherwise text |
| Headless, scheduled | No one is there: the tool says so, and the model takes the safest choice and reports it |

- **When to ask:** only if the answer changes what is built and the code cannot tell. The prompt gets one line on this. More than two rounds of questions in a turn gives the model a reminder.
- **It is not a permission.** Answering a question never allows an action. "Shall I delete it?" still meets the gate.
- **MCP requests for input** use the same card, with the server's name on it. Password-like fields are refused.

## 4. Questions that do not stop the work

The part we have not seen elsewhere, though we have not searched every tool.

With `assume`, the model says what it will do unless told otherwise, and goes on: *"I'll use SQLite. Tell me if you want Postgres."* The question stays on screen.

- Fry marks a checkpoint at that point, using the ones it already takes.
- **You agree or say nothing:** the assumption is listed in the final reply.
- **You disagree:** your answer arrives as a steer, with the list of files changed since. The model corrects them, or you choose to go back to the checkpoint.
- **Not allowed** for anything that cannot be undone. In code: the assumption never answers a gate.

## 5. Plans you can approve

Plan mode only blocks changes today. New: `propose_plan`, with the goal, steps, files, how it will be checked, and open questions.

- You choose: **go**, **go and ask before edits**, **change it** (opens in your editor), or **no**, with a comment.
- An approved plan fills the todo list. Steps that leave the plan are marked, not blocked.
- The plan is in the log, so it survives compaction whole.

## 6. Better approvals

1. **Say what is at stake:** each card says "can be undone with /undo" or "cannot be undone", from code, not from the model.
2. **Several at once:** waiting approvals show as one list; answer all or one by one. Gated actions are always one by one.
3. **Approve with a change:** edit the command or the diff, then allow it. The model sees what really ran.
4. **Away from the desk:** with `approvals.away` on, a request that waits 60 seconds also goes to your paired Telegram. The first answer counts. No answer is never a yes.
5. **Rules that suggest themselves:** after the fifth "yes" to the same harmless kind of command, Fry offers a rule and shows its text. Never for gates, deleting or network access.

## 7. Small things that help

- **`/btw <question>`:** answered from a copy of the conversation, with no tools, while the main work continues.
- **`/status` while it works:** current step, todo, running jobs, time and cost. No model call.
- **Pause:** finish the current step, then wait.

## 8. Build order

1. Inbox events, Esc, Up, the note around steers. Own loop, terminal.
2. The Claude Code spike, then `steer`.
3. `ask_user` in the core and the terminal; then browser, Telegram, voice.
4. `ask_user` for Claude Code through Fry's tool server (Phase 13 §2 builds that; the first tool can go in here).
5. Commands to the background; "now".
6. Plans, approvals, MCP input.
7. Assumptions, `/btw`.

## 9. Tests

- A scripted model gets a steer after each kind of step: text, one tool, parallel tools, a failed tool, a waiting approval.
- Kill the process with two messages waiting, resume, and both are there.
- Property test: any order of messages, Esc and tool results gives a conversation the providers accept.
- Every place answers the same question, and the first answer wins.
- An assumption can never pass a gate.
- Real check with Claude Code: ask for five files, and after the second say "use tabs".

## 10. Done when

- [x] A correction reaches Fry's own loop at the next step, and Claude Code in the same turn, or Fry says why it cannot.
- [x] Nothing typed is lost by Esc, a crash or a model switch.
- [x] The model can ask, and be answered, in the terminal, browser, Telegram and by voice.
- [x] A message during a ten-minute command is acted on within seconds.
- [ ] On a set of unclear tasks, it asks at least when the task cannot be done without an answer, and stays quiet on the clear ones. *One of each tried with haiku; a set for the evals is still to write.*

## 11. Risks

| Risk | Answer |
|---|---|
| It asks too much | Count questions per task in the evals. A setting: `questions: "few" \| "normal" \| "never"` |
| Claude Code does not take messages mid-turn | Fall back to cancel and continue, and say so |
| Steers make the model lose its place | The note, and the todo list sent again with it |
| Cutting a reply loses paid work | What was written stays in the log, as Esc does now |

## 12. Results

**The spike.** A message sent to `claude` in mid-turn reaches the model after the tool that runs, and the turn ends once. One that comes too late starts a second result, so Fry keeps the turn open for it. After an interrupt a message `claude` had not read would stay queued there: Fry withdraws it with `cancel_async_message`. Fry also found that it had counted Claude's cost too high: `claude` reports a running total for its process, not the cost of a turn. Fixed.

**With real Claude (haiku, Fry's prompt and tools):**

| Check | Result |
|---|---|
| Five files, "use tabs" sent after the second | Delivered at the next step, 1.1 s later. All five files ended with tabs, in one turn |
| A task that says it needs a decision | Asked one question with three choices before writing anything, then built what was chosen |
| "Write hello.txt" | Asked nothing |
| `/btw` while it wrote files | Answered in 1.9 s; the work went on, and its conversation did not see it |
| A task in plan mode | Read the folder, proposed a plan, and wrote the files after a yes, without asking for each edit. It still asked before running its tests |

**Also checked:** the question, plan, assumption and waiting-message views in a real browser with a scripted model; Telegram against a stand-in server; voice with scripted speech; everything else in unit tests.

**Differences from the plan**

- There is no `inbox.edited`: taking a message back and sending it again is a removal and an addition. `inbox.delivered` is `inbox.removed` with a reason.
- Headless and scheduled runs have no question tools at all, instead of tools that say nobody is there. It costs no tokens and cannot loop.
- In chat, a question nobody answers in time goes to "you decide", since work would otherwise hang.
- `/btw` with Claude runs a second `claude` without tools, on Fry's account of the conversation. Other agents cannot do it, and Fry says so.
- `/pause` holds Fry's own loop and Claude under Fry's tools. An agent with its own tools cannot be held.
- VS Code gets questions as a choice list. Its protocol has no free text there.

## 13. Not built (11b)

- Approvals that go to your Telegram when you are away (§6.4). The gateway is a separate program, so this needs a way for the two to talk.
- Rules that suggest themselves after five yeses (§6.5).
- Editing a diff before allowing it (§6.3). Commands can be edited.
- Going back to the checkpoint of an assumption with one key (§4). `/rewind` does it by hand, and the model is told which files changed.
- Marking steps that leave an approved plan, and opening the plan in your editor (§5). A plan is changed by saying what should be different.
- Messages coming back into VS Code's input after a stop.
- A count of questions per task in the evals (§11).
