# Hey Fry: talk to your computer

Say **"Hey Fry"**. Light runs around the edge of your screen: Fry is listening. Say what you want, in your own words. Fry shows what it understood and does it with the apps on your computer. It speaks only to answer you, when something went wrong, or when it has to ask. Press **Esc** or say **"bye"** and it is gone.

> *"Hey Fry, open my email and find the invoice from Ada."*
> *"Hey Fry, set a timer for ten minutes."*
> *"Hey Fry, turn it down a bit and play the next song."*
> *"Hey Fry, make a folder for the Lisbon trip and put the tickets from Downloads in it."*

It works on macOS 14 or later, Windows 10 and 11, and Linux with GNOME on Wayland.

## Set it up

1. **Pick a model**, if you have not: run `fry` once. Any model Fry can use with its own tools will do; a fast one feels best here.
2. **Run `fry hey setup`.** It gets what Fry needs to hear you, asks how you want it, and starts it. The arrow keys move, Enter takes what is marked, Esc leaves without changing anything.

| It asks | You choose |
|---|---|
| Which voice Fry has | You hear each one as you move to it. Or none: answers are then only shown |
| How freely it may work | Automatic, Careful, Manual or Hands off: see [What it asks first](#what-it-asks-first) |
| When it speaks | Only when it matters, or after everything |
| How it understands you | On this computer, or with [Gemini Live](#gemini-live) |
| What wakes it | "Hey Fry", "Hey Computer", a name of your own, or no name: then it listens only after the hotkey |
| How it shows itself | Light around the whole screen, or a small orb |
| What matters most | With Claude: fast and sure, fastest, or most thorough |
| Whether it starts when you log in | Yes also adds the [icons](#icons-hotkey-and-start-at-login) |

Run it again whenever you want to change something. The first `fry hey` or `fry hey start` asks the same questions. Later, `fry hey` runs it in a terminal and `fry hey start` in the background.

To hear you, Fry uses [whisper.cpp](https://github.com/ggml-org/whisper.cpp), a free program that turns speech into text on your own computer, and its English model (148 MB). Setup asks before it downloads the model, and on a Mac with Homebrew before it installs the program. Elsewhere it prints the command.

More natural voices on a Mac: System Settings › Accessibility › Spoken Content › System Voice › Manage Voices. They then show up in setup.

The first time, the system asks for what Fry needs:

| System | What it asks |
|---|---|
| macOS | Microphone, Accessibility and Screen Recording for the app that runs Fry (your terminal, or **Hey Fry** when you start it from its icon). The last two are in System Settings › Privacy & Security |
| Windows | Nothing. If Fry hears nothing, check Settings › Privacy & security › Microphone: it must be on, for desktop apps too |
| Linux (GNOME) | The screen-sharing dialog. `fry live --install-overlay` adds the light and the orb, after you log out and in (run it again if you installed it with an earlier Fry); without it a notification says that Fry is listening |

## What you can say

**These work at once, without a model, also offline:**

| | |
|---|---|
| Time | "what time is it", "what's the date" |
| Sound and music | "volume up", "set the volume to 30", "mute", "pause the music", "next song" |
| Apps and sites | "open Spotify", "open YouTube", "search for train times to Porto" |
| Timers | "set a timer for ten minutes", "remind me in an hour to call mum", "how long is left", "cancel the timer" |
| The computer | "how's the battery", "lock the screen" |
| Your morning | "good morning": the time, the battery, your timers, and the scheduled jobs still to come today |
| Tabs, windows, pages | "close this tab", "new window", "minimize this", "scroll down", "zoom in", "full screen", "go back" |
| Editing | "copy that", "paste it here", "undo", "select all", "save this" |
| The screen, places, settings | "take a screenshot", "open my downloads", "open Bluetooth settings" |
| Teaching it | "remember that my sister is called Meera", "when I say movie time, open Netflix", "forget everything you learned" |
| Routines | "remember how to do that", then the same words again; "take that back" |
| Showing it | "watch me do the weekly report", then do it, then "done" |
| Moving on | "send this to my phone", "continue what I was doing" |
| While it works | "what are you doing?" |
| Itself | "what can you do", "stop", "never mind", "bye" |

It also understands these when a word was misheard, as in "clothes this tab". Tabs, editing and the screen need the same permission as using your apps.

Several in one sentence work too: "open Spotify and turn the volume up".

**Everything else goes to the model.** It can see and use all your apps, run commands, read and write files, look things up on the web, use your [MCP servers](extending.md), and remember what you tell it. That memory is the same one [Fry has everywhere](assistant.md).

Afterwards Fry listens for 8 more seconds, so you can give the next command without its name. If it has a question that can wait, it asks it when you pause.

**You always come first.** Speak while Fry is speaking, and it stops and listens. While it works, *"Hey Fry, no, the other folder"* corrects it in the middle, without starting again, and *"and then close it"* is done afterwards. Small things, such as the volume, happen beside the work. **Esc**, *"stop"* and *"bye"* end whatever it does. While the light is on, Esc is Fry's and does not reach your apps. On Linux, Esc needs the newest overlay: run `fry live --install-overlay` again, then log out and in.

**The second time is quick.** When you ask for the same task in your apps a second time, Fry asks once whether to remember how it is done. Say yes, and from then on those words run it at once, without a model. Risky steps are still asked about each time. See [routines](live.md#routines-the-second-time-needs-no-model).

**Ask about what you see:** "what does this error mean?", "read this to me", "what's on my screen?" Fry reads the window in front.

When something is unclear, Fry asks you aloud, with at most three choices. Say one of them, "the second one", something else, or "you decide".

## Gemini Live

By default Fry turns your speech into text on your computer. With Google's Gemini Live, a model hears your voice itself: it understands unclear speech and other languages better, and answers in a natural voice.

1. Get a free key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).
2. Run `fry auth set gemini` and paste it there.
3. Run `fry hey setup` and choose **Gemini Live**.

**What you should know first:**

- From Fry's name until the light goes out, what the microphone hears goes to Google. On the free plan Google may use it to improve its products, and people there may listen to it. Say nothing private. You must be 18 or older.
- Fry's name, and your yes or no when Fry asks something, are always understood on your computer.
- The free plan has limits, which Google can change. When it cannot be used, Fry understands you on your computer instead.
- Bigger tasks are still done by the model you chose for Fry, with the same questions first.

## What it learns

Fry learns from what you say to it: words it mishears ("No, I said open Slack"), what you mean by your own phrases, what you ask it to remember, and which apps you use most. It never learns from your screen, your files, or talk that was not for it, and it keeps nothing that looks like a password, a PIN or a card number.

It is all in one file on your computer. `fry hey learned` shows it, `fry hey forget 3` removes the third line, `fry hey forget all` everything.

## What it asks first

You choose how much Fry asks, in `fry hey setup`:

| | It asks before |
|---|---|
| **Automatic** (unless you choose another) | sending, posting, paying, deleting, installing, changing security settings, shutting down; replacing a whole file; commands it does not know to be harmless |
| **Careful** | the same, and before any command that does more than read and any change to a file that is there |
| **Manual** | every step that is more than looking |
| **Hands off** | nothing. It would also send, delete, buy and install without asking, and a misheard word or a trick hidden in a web page or a mail could make it do so. Setup asks twice before it turns this on |

It asks **out loud**, and shows the question with two buttons. What no setting allows, such as deleting your whole home folder, is refused in all four.

Harmless commands are a short list in Fry's code: opening apps, files and web pages, playing music, the volume, making folders, and copying or moving your own files to where nothing is replaced. Typing into a terminal counts as a command. Reading keys and hidden settings is always asked about, except in Hands off.

Say "yes" or "no", or click. No answer within 30 seconds means no. The list is fixed in Fry's code; the model does not decide what counts as risky. Password fields and password managers are never read. More in [Fry Live](live.md#what-fry-does-and-does-not-do).

## The light

When Fry hears its name, light runs up from the bottom of the screen along both sides and closes at the top. On macOS and Windows it swells with your voice.

| Light | Fry is |
|---|---|
| all colours, breathing | listening |
| all colours, running faster | doing it, with what it understood written below |
| all colours, pulsing | speaking, with its answer below |
| amber | waiting for your yes or no |

No light means Fry is asleep. It never takes your clicks or the keyboard. If you turned animations off in your system's settings, it stands still. Where the light cannot be drawn, Fry shows the orb, which you can also choose: blue listens, orange works, green speaks, yellow asks.

## Icons, hotkey and start at login

```bash
fry shortcuts install            # the icons and the hotkey
fry shortcuts install --login    # also start Hey Fry when you log in
fry shortcuts remove
```

| | Icons "Fry" and "Hey Fry" | Hotkey: listen now, without the name |
|---|---|---|
| macOS | in Applications (your own, `~/Applications`) and Spotlight | Control+Option+Command+Space |
| Windows | in the Start menu | Ctrl+Alt+Space |
| Linux | among your apps | Super+Alt+Space on GNOME |

On macOS and Windows the hotkey works while Hey Fry runs. On GNOME it also starts it. Clicking the **Hey Fry** icon starts it, or makes it listen if it is already running.

## What it hears

- **Nothing you say while Fry sleeps leaves your computer.** To hear its name Fry turns speech into text here, on your computer, and throws away what was not for it. It is not saved, logged or shown.
- After its name, your words go to the model you chose, as if you had typed them. With [Gemini Live](#gemini-live) your voice goes to Google, from its name until the light goes out.
- Audio stays in memory and is never written to disk.
- If you only set up speech to text on the internet (OpenAI, Groq), Fry does not listen for its name at all. Press the hotkey, then speak.
- When the screen locks, the task in progress stops.
- Anyone near the microphone can talk to it. It does not know who is speaking.

## Settings

In `~/.config/fry/config.json`:

```json
{
  "assistant": {
    "ask": "risky",
    "voice": "Samantha",
    "pace": 1.1,
    "names": ["friday", "jarvis"],
    "look": "glow",
    "speak": true,
    "replies": "needed",
    "engine": "local",
    "followUpSeconds": 8,
    "model": "sonnet",
    "apps": "all"
  }
}
```

| Setting | |
|---|---|
| `ask` | `"risky"` (Automatic), `"changes"` (Careful), `"everything"` (Manual) or `"nothing"` (Hands off) |
| `voice` | A voice of your system, by its name. Its own when unset |
| `pace` | How fast it speaks: 1 is the voice's own pace, 1.2 a fifth faster |
| `listen` | `"hotkey"`: it does not listen for its name |
| `look` | `"glow"`: light around the screen. `"orb"`: a small orb |
| `names` | What it answers to. `["fry"]` when unset. Two syllables or more are heard best. A weekday such as "Friday" only counts after "hey" |
| `speak` | `false`: answers are shown, not spoken |
| `replies` | `"needed"`: it speaks only when it matters. `"always"`: it also says what it did |
| `engine` | `"local"`: it understands you on this computer. `"gemini"`: with [Gemini Live](#gemini-live) |
| `gemini` | `{ "voice": "Kore", "model": "gemini-4-live" }`: Gemini's voice (also Puck, Charon, Aoede, Fenrir, Leda, Orus, Zephyr) and model |
| `learn` | `false`: it learns nothing |
| `followUpSeconds` | How long it listens on after an answer; `0` for not at all |
| `model` | The model it uses, when it should not be Fry's usual one |
| `apps` | `"all"`, or a list such as `["firefox", "files"]` |

| `language` | `"es"`, `"fr"`, `"de"`, `"it"`, `"pt"` or `"hi"`: see below |

## Another language, another voice

- `fry hey language es` lets you speak with it in Spanish. Also `fr`, `de`, `it`, `pt`, `hi`, and `en` to go back. It says what else is needed, such as a speech model that knows more than English. The quick commands above are understood in English only; everything else, and "yes", "no", "stop" and "bye", in your language.
- `fry hey voice` shows the commands that install a natural voice (Piper), made on your computer. Fry does not download it by itself. Then set `"voice": "neural"`.
- `fry hey speakers` checks your loudspeakers: whether Fry takes its own voice for yours, and whether it hears you while it speaks.

## If something is wrong

- **It does not wake up.** `fry hey test` listens for 20 seconds and shows how loud your microphone is and what Fry makes of your words, then says what to change. If it hears you but not its name, another name may work better: `fry hey setup` changes it. `fry hey status` says whether it runs and what it hears with. Its log is `~/.local/share/fry/assistant/hey.log` (started from the icon on a Mac: `~/Library/Logs/hey-fry.log`).
- **It stops in the middle of a sentence by itself.** It takes its own voice for yours. `fry hey speakers` checks that. Turn the speakers down a little, or use headphones.
- **It does not stop when you speak over it.** Speak louder than it does, or press Esc.
- **It understood something wrong.** Say "No, I said…" with the right words: it remembers. [Gemini Live](#gemini-live) understands unclear speech better.
- **It is slow to answer.** The time goes to the model. `fry hey setup` offers faster ones.
- **The microphone was unplugged.** Fry says so, and listens again when it is back.
- **It cannot use an app on Windows that runs as administrator.** Windows does not let ordinary programs do that. Do that step yourself.
