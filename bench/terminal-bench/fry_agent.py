"""Fry as a Harbor installed agent, for Terminal-Bench 2.0 (Phase 6 §3.5).

Unverified: written against Harbor's installed-agent pattern (BaseInstalledAgent,
create_run_agent_commands returning ExecInput), using Harbor's own Claude Code agent as
the reference. Harbor's API moves; check the class and method names against the Harbor
version you install, and compare with harbor/agents/installed/claude_code.py.

    export FRY_MODEL=sonnet ANTHROPIC_API_KEY=...        # any model Fry can use
    export FRY_TARBALL_URL=https://github.com/shashank-jain1/fry/releases/latest/download/fry.tar.gz
    harbor run -d terminal-bench@2.0 --agent-import-path fry_agent:FryAgent
"""

import os
import shlex
from pathlib import Path

from harbor.agents.installed.base import BaseInstalledAgent, ExecInput  # type: ignore[import-not-found]

# Keys Fry may use inside the task container. Only those that are set are passed on.
PASSED_ENV = [
    "FRY_MODEL",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "FRY_TARBALL_URL",
]


class FryAgent(BaseInstalledAgent):
    @staticmethod
    def name() -> str:
        return "fry"

    @property
    def _install_agent_template_path(self) -> Path:
        return Path(__file__).parent / "install-fry.sh.j2"

    def create_run_agent_commands(self, instruction: str) -> list[ExecInput]:
        env = {k: v for k in PASSED_ENV if (v := os.environ.get(k))}
        model = env.get("FRY_MODEL", "sonnet")
        # Full mode: the task container is the sandbox. --json writes every event, so token
        # use can be read back from the agent log afterwards.
        command = (
            f"fry -p --json --mode full -m {shlex.quote(model)} {shlex.quote(instruction)} "
            "2>&1 | tee /logs/agent/fry.jsonl"
        )
        return [ExecInput(command=command, env=env)]
