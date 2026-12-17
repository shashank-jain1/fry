# Fry on Terminal-Bench

[Terminal-Bench 2.0](https://www.tbench.ai) runs through the [Harbor](https://www.harborframework.com) harness: each task is a Docker container, an agent works in it, and the task's tests decide the result.

`fry_agent.py` is a Harbor installed agent: `install-fry.sh.j2` installs Node 24 and Fry's release tarball in the container, then each task runs `fry -p --json --mode full`. The container is the sandbox, so Fry runs in full mode. Every event is saved to `/logs/agent/fry.jsonl`, and tokens can be summed from it with `fry eval`'s parser (`parseFry` in `packages/cli/src/evals/run.ts`).

**Status: unverified.** The adapter follows Harbor's documented installed-agent pattern, but it has not been run: that needs Harbor installed, the task images pulled, and an API key for the model. Check the base class and method names against your Harbor version first (compare `harbor/agents/installed/claude_code.py`).

```bash
pip install harbor                 # see Harbor's docs for the current install
export FRY_MODEL=sonnet ANTHROPIC_API_KEY=…
cd bench/terminal-bench
harbor run -d terminal-bench@2.0 --agent-import-path fry_agent:FryAgent -n 4
```

To compare against Claude Code on the same model, run Harbor's built-in `claude-code` agent with the same model and task set, and compare solved tasks and tokens per solved task. Report the Fry version, model, Harbor version and date with any result.
