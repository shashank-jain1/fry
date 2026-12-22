# Phases

[PLAN.md](../../PLAN.md) holds the overall design. Each file here is the working checklist for one phase: what it delivers, what it depends on, and how we know it is done. Section numbers such as "4.3" refer to PLAN.md.

| Phase | Status | Doc |
|---|---|---|
| 0. Foundations | Done | [phase-0-foundations.md](phase-0-foundations.md) |
| 1. Coding agent | Built, real-model check pending | [phase-1-coding-agent.md](phase-1-coding-agent.md) |
| 2. Context engine | Built, real-model check pending | [phase-2-context-engine.md](phase-2-context-engine.md) |
| 3. Extensibility and workflows | Built, real-model check pending; 3b items listed | [phase-3-extensibility.md](phase-3-extensibility.md) |
| 4. Models and agents | Built, real-model check pending; 4b items listed | [phase-4-models-and-agents.md](phase-4-models-and-agents.md) |
| 5. Personal assistant | Built; real Telegram check pending; 5b items listed | [phase-5-assistant.md](phase-5-assistant.md) |
| 6. Hardening | Built; first release, CI run and API-model check pending; 6b items listed | [phase-6-hardening.md](phase-6-hardening.md) |
| 7. GUI | Built; real-model, desktop-window, VS Code and phone checks pending; 7b items listed | [phase-7-gui.md](phase-7-gui.md) |
| 8. Live computer control | Stages A–E built and tested in a private GNOME session (overlay, voice, stats, workflows, gateway, GUI); realtime spike and Windows not done; macOS is Phase 9 | [phase-8-live-control.md](phase-8-live-control.md) |
| 9. macOS and install | Built and released as v0.1.0; tests pass on GitHub's Macs; a person's own Mac and a real microphone are still to try | [phase-9-macos-and-install.md](phase-9-macos-and-install.md) |
| 10. Hey Fry | In progress on the `hey-fry` branch | [phase-10-hey-fry.md](phase-10-hey-fry.md) |

Phase 8 is written in full detail. The others are checklists for now: each gains the same level of design detail when its turn comes, and a result section like Phase 0's when it ends.

Phase 8 does not have to wait for Phase 7. Its first stages need only Phases 1 and 2.
