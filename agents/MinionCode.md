# Minion Code

- Built-in name: `minion-code`
- Default command: `uvx … minion-code acp`
- Upstream: [Minion Code](https://github.com/femto/minion-code#-acp-protocol-support)

Install [uv](https://docs.astral.sh/uv/) and configure a model provider in
Minion. ACPX launches Minion Code in an isolated Python environment with a
compatible ACP SDK. The first launch can download the package and its
dependencies. The isolated launch also keeps Minion Code's included `mcode`
executable away from the MiniMax Code profile.

```bash
acpx minion-code exec 'summarize this repository'
```

For a prepared virtual environment, [override the profile](../docs/custom-agents.md)
with the absolute path to its `minion-code` executable and the `acp` argument.
