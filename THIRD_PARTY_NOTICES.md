# Third-party notices

Fry contains no code copied from other projects yet. It depends on these packages at runtime, each under its own licence:

| Package | Licence | Used for |
|---|---|---|
| `@earendil-works/pi-ai` | MIT | Model providers, streaming, prompt caching, usage accounting |
| `@earendil-works/pi-tui` | MIT | Terminal rendering, editor, Markdown, overlays |
| `@vscode/ripgrep` | MIT | Ships a ripgrep binary for the `grep` and `glob` tools |
| ripgrep (binary, via `@vscode/ripgrep`) | MIT or Unlicense | Fast file search |
| `@modelcontextprotocol/sdk` | MIT | MCP client (stdio and HTTP) |
| `yaml` | ISC | Skill, command, agent and workflow files |
| `@agentclientprotocol/sdk` | Apache-2.0 | ACP client (agent backends) and server (`fry acp`) |

When code from another project is copied or adapted into Fry, add it here with its source, licence and copyright line.
