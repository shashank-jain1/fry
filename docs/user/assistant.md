# Personal assistant

## Memory

Fry keeps what it should remember in plain Markdown files you can read and edit:

| File | Holds |
|---|---|
| `~/.config/fry/USER.md` | About you: name, preferences, how you like to work |
| `~/.config/fry/MEMORY.md` | Notes and facts; long ones get their own file under `memory/` |
| A file per project folder, in Fry's data folder | What matters for that project |
| `~/.config/fry/SOUL.md` | Fry's personality, if you want to change it |

Each new session gets them as a snapshot. The model saves with its `memory` tool when you tell it something worth keeping; you can with `/remember <text>` (also with agent backends, and in Telegram). Entries that look like instructions ("always run…", "ignore previous…") or secrets are refused, so a web page cannot plant a standing order.

- `/memory` shows them; `/memory edit user` opens one in your editor.
- `fry memory`, `fry memory path`, `fry memory forget <words>`.

## Searching past sessions

Everything Fry did is logged. `fry search <words>` (stemmed, best match first) finds it from the shell; the model can do the same with its `session_search` tool ("what did we decide about the cache last week?").

## Telegram

1. Create a bot with @BotFather in Telegram and copy its token.
2. `fry gateway setup` (or `/gateway` in a session) and paste the token. It is saved readable only by you and never logged.
3. `fry gateway` starts it. `fry gateway --print-service` prints a systemd or launchd unit if you want it always running.

Nobody can use the bot until you approve them. A stranger who writes to it gets a pairing code; approve it with `fry gateway pair <code>` or from `/gateway`. The first person you approve is the owner. `fry gateway pending`, `revoke` and `status` manage access.

In the chat:

- each chat has its own session; progress is edited into one message as Fry works;
- approvals arrive as **Allow / Deny** buttons, and are denied after 10 minutes without an answer;
- a message you send while Fry works is read at its next step. `/now <text>` is read at once, `/next <text>` after the current work, and `/btw <question>` is answered on the side. `/stop` says which messages it had not read; `/helpers` lists [helpers](models-and-agents.md#helpers), and a second `/stop` stops them;
- Fry's questions come with buttons; you can also answer in your own words. No answer in time leaves the choice to Fry;
- `/new`, `/stop`, `/pause`, `/status`, `/model`, `/mode`, `/cd`, `/memory`, `/remember`, `/jobs`, `/approve`, `/deny`, `/resume` work as commands;
- `/mode full` and `/mode auto` are for the owner only; `/cd` only goes to trusted folders and those in `gateway.folders`;
- people other than the owner do not see or change your memory (`/memory`, `/remember`), cannot `/resume` sessions, and their scheduled jobs run at most in auto-edit and see only their own jobs;
- a card from a scheduled job or webhook says which run is asking and is answered with its buttons; `/approve` and `/deny` answer only the chat's own requests;
- revoking the owner makes nobody the owner: the next person you approve becomes it.

`/phone` in the terminal moves that session into your chat, and `/here` in the chat brings what is open on the computer to you. `/night` shows the [night shift](getting-started.md#work-through-a-list-at-night) and takes your yes or no. `/taste` proposes a rule from your corrections. All four are for the owner only.

## Scheduled jobs

```bash
fry cron add "every weekday at 9am" "summarise my open PRs"
fry cron add "in 20 minutes" "remind me to check the deploy"
fry cron add "0 18 * * 5" "draft my weekly notes from this week's sessions"
fry cron brief "every day at 8am"      # a daily brief
fry cron list | rm | pause | resume | run | log
```

You can also just ask in chat: "remind me every evening to…".

- Each run is a fresh session in **plan mode with a $0.50 budget**, unless the job says otherwise (`--mode auto`, `--budget 2`).
- Its reply goes to your Telegram chat, or to a desktop notification. A run with nothing to report answers `[SILENT]` and sends nothing. A run that wants to save to memory has to ask, since nobody watches what it reads.
- Jobs run while `fry gateway` is running. A run missed by less than two hours runs once when it starts.

A routine of yours can run on a schedule too, without a model: `fry cron add "every friday at 16:00" --routine weekly-report`. See [routines](live.md#routines-the-second-time-needs-no-model).

## Webhooks

```json
{
  "gateway": {
    "webhooks": {
      "port": 8787,
      "hooks": {
        "github": {
          "secret": "env:GITHUB_HOOK_SECRET",
          "signature": "github",
          "prompt": "Triage this GitHub event and tell me if I need to act.",
          "budget": { "usd": 1 }
        }
      }
    }
  }
}
```

`POST /hooks/github`, signed with HMAC-SHA256, starts a run (or a `workflow`) and delivers the result to the owner's Telegram chat, or to `"deliver": "local"` (a desktop notification) or `"telegram:<chat id>"`. `"signature": "github"` reads GitHub's `X-Hub-Signature-256` header; the default is `X-Fry-Signature` in the same format. The secret is `"env:NAME"`, `"auth:<name>"` (from Fry's key file) or the secret itself. Each signed delivery is accepted once: a repeat of the same body, or of the same `X-GitHub-Delivery` / `X-Fry-Delivery` id, gets 409. Send a fresh `X-Fry-Delivery` id when you mean to deliver the same body twice. It listens on 127.0.0.1 unless you set `host`. The event body reaches the model as untrusted data, never as instructions.

## Profiles

`--profile work` (or `FRY_PROFILE=work`) keeps a separate config, keys, memory, chats and jobs. `fry profiles` lists them.
