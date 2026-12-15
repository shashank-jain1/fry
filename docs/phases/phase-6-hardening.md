# Phase 6 — Hardening

**Status:** planned.

**Goal:** Fry is safe to leave running, measurably good, and easy to install.

**Depends on:** Phases 1–5.

## Delivers

- [ ] Guardian auto mode: a model reviews flagged actions; repeated blocks fall back to asking
- [ ] Benchmark runs on Terminal-Bench and a fixed in-house task set, tracked over time
- [ ] Trajectory export and an eval runner for regression tests
- [ ] Execution backends: Docker and SSH
- [ ] Themes and skins; custom keybindings; scriptable status line
- [ ] Onboarding wizard, `fry doctor`, self-update
- [ ] One-line install and packaged releases
- [ ] User documentation

## Done when

- A published benchmark result, with tokens per solved task below Claude Code and opencode on the same model.
- A new user goes from install to a first reply in under two minutes.
- A security review of the sandbox, permission engine, gateway and plugin loading is complete, with findings fixed.
