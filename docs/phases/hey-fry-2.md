# Hey Fry 2: quiet, interruptible, and it learns

**Status:** built, 22 Dec 2026, released in 0.4.0. Gemini Live has only been tested against a stand-in (§9).

**Why:** the user tried 0.3.0 on their Mac.

| They said | Now |
|---|---|
| "It says something after every action" | After an order it says nothing. It speaks to answer, when something went wrong, or when it must ask (§2) |
| "When it assumes a big pause then it can ask something" | A question that can wait is asked after 4 seconds of silence, once (§2) |
| "If it is saying something and I interrupt, it should listen to me first" | Speak over it: it is silent at once and does what you say (§3) |
| "Even if I press Esc it does not escape… if I say bye then it should go" | Both send it away, also in the middle of a task (§3) |
| "Integrate Gemini Live" | A choice in `fry hey setup` (§4) |
| "Sometimes it misinterprets" | A list of what people ask each system for, matched by sound; the names of the installed apps; Gemini Live hears the voice itself (§4, §5) |
| "Learn over time, not by reading the screen but by the commands" | It learns from what it is told, and from corrections (§6) |

---

## 1. What others do

OpenAI's Skydive (14 Dec 2026) uses one model that sees the desktop as video and speaks. It starts before the sentence is over, can be redirected while it works, stops on a double Esc, and asks only before sending or deleting for good. OpenAI says nothing about it learning.

Taken from it: redirecting in the middle, Esc, and few questions. Not taken: video of the whole desktop, which would send everything on the screen to a service all the time. Fry goes on reading the controls of the app it works in.

## 2. When it speaks

`words.ts` decides from the user's words whether something is to be **done** ("open", "send", "make…") or **told** ("what", "read me", "…and tell me").

| | Order | Question |
|---|---|---|
| It worked | shown under the light, not said | said |
| It did not, or it did something else | said | said |
| The model asks back | said | said |

This is code, not a request to the model: models like to talk. `replies: "always"` brings the old way back.

**Questions that can wait.** The model ends its reply with a line `Later: <question>`. Fry asks it after 4 seconds of silence (half of the follow-up time when that is shorter). A new command drops it.

**Half a sentence.** "Set the volume to…": Fry waits for the rest and joins the two. After 3.5 seconds it asks "Set the volume to what?".

## 3. Interrupting and leaving

**Speaking over it.** Until now the microphone was off while Fry spoke. Now Fry plays its voice through its own driver, so it knows what is being played, and listens at the same time.

- `EchoGuard` learns how Fry's voice comes back through the room: how late, and how loud in each of eight pitch ranges. What is louder than that in two ranges is somebody else.
- Then Fry is silent, and the driver starts their sentence 0.7 s earlier, so the first word is not lost.
- If the words turn out to be Fry's own, it says the sentence once more, to the end.

In simulated rooms: no false alarm in 24 runs. The user was noticed after 0.22 s (median). None of 48 were missed when they are 6 dB louder than Fry in the microphone, 13 of 48 at the same loudness, 15 of 48 when they are 6 dB quieter. With headphones none were missed.

**Leaving.** Escape is Fry's only while the light is on; asleep, the key belongs to the apps. When Fry itself presses Escape in an app, it gives the key back for that moment. "Bye", "goodbye", "go away" and "that's all" do the same by voice; without its name only while Fry is awake.

## 4. Gemini Live

A model that hears the voice itself, so there is no text in between to get wrong, and that answers in a natural voice.

**The cost.** `gemini-4-live` is free; for it Google lists no limit on requests per day, and 65,000 tokens a minute. The newer `gemini-live-1` allows 20 requests a day for free.

**The price of free.** Google may use what is sent on the free plan to improve its products, and people may review it. It says not to send anything confidential, and that users must be 18 or older. Setup says this before the choice, and the default stays "on this computer".

```
microphone ─ driver ─┬─ whisper on this computer: only the name, and yes or no
                     └─ after the name ─ Gemini Live ─┬─ computer: volume, apps, timers, key presses
                                                      ├─ do_task: Fry's own agent and model
                                                      ├─ remember, ask_later, goodbye
                                                      └─ its voice, when there is something to say
```

**Rules, all in code:**

1. No sound leaves the computer before the name was heard, or after the light went out.
2. While Fry waits for a yes or no, Gemini hears nothing and its calls are refused. The answer is understood on this computer, so a yes is always the user's.
3. What Gemini may do by itself is what quick commands do. Everything else goes through `do_task`, with the same questions as before. With "Manual", everything does.
4. "Bye" and "stop" are found in the words themselves, whatever the model makes of them.
5. The key is part of the address Google asks for, so the address is never logged or shown.
6. When Google cannot be reached, the request is understood on this computer, and for a minute Fry does not try again.

The connection stays open for 100 seconds after the last request, so the next one starts at once, and a conversation goes on where it was.

## 5. Understanding on this computer

- **`tasks.ts`**: 45 everyday tasks with the ways people say them, and how macOS, Windows and Linux each do them. Nothing in it deletes, sends or installs.
- **`sounds.ts`**: compares how words sound, so "clothes this tab" closes the tab. A second task that fits nearly as well means none is taken. "Not", "all", "send" and "delete" never count as misheard.
- **`apps.ts`**: the names of the installed apps, to correct "open spotty fly", and as a hint for speech to text.

On a list written for this: 24 of 27 misheard commands were understood, and none of 32 other sentences was taken for one. The list is ours; real speech will be harder.

## 6. Learning

In `assistant/learned.json`, on this computer, readable only by the user.

| It learns | From |
|---|---|
| Words it mishears | "No, I said open Slack" (at once), or the same thing said again after a failure (twice) |
| Your own words for something | The model did one harmless thing for them twice: the third time no model is needed |
| Phrases | "When I say movie time, open Netflix" |
| Facts | "Remember that my sister is called Meera" |
| Apps you use most | How often you ask for them |

**Never** from the screen, from files, or from talk that was not for Fry. Nothing that looks like a password, a PIN, a card or a number of four digits or more is kept. What it learned gives no permission for anything. `fry hey learned` shows it, `fry hey forget` removes it, `learn: false` turns it off.

## 7. What the drivers gained

| | |
|---|---|
| `stream` | the microphone in pieces of 40 ms, from the start of the sentence going on |
| `play`, `played`, `hush` | sound piece after piece; silence at once |
| `mute` with `keepMs` | listening again from a little earlier |
| Escape | `shell-command` `dismiss`, while the light is on |
| `synth` (Windows) | a sentence as sound |

GNOME: the overlay is version 4 and must be installed again for Escape.

## 8. Settings

`replies`, `engine`, `gemini: { model, voice }`, `learn`: see [hey-fry.md](../user/hey-fry.md#settings).

## 9. Tested, and not

**Tested**
- The behaviour above, with a stand-in for the driver, the model and Google.
- The echo guard, with recorded voices in simulated rooms.
- On GitHub's Macs and Windows machines, with the real drivers: Escape while the light is on, and not while Fry presses it or sleeps; the microphone stream; the whole way from "Hey Fry" to a sent form with recorded speech, where the order is carried out without a word.
- Playing sound piece by piece and stopping it: on a Mac, and on Linux without sound.

**Not tested**
- Playing sound on Windows: GitHub's Windows machines have no speakers.
- Escape on GNOME.
- Gemini Live with a real key. The messages follow Google's reference; how often it speaks when it should not, only use will show.
- A person speaking over Fry in a real room.
