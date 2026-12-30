# Deep Agents Code

- Built-in name: `deepagents`
- Default command: `dcode --acp`
- Upstream: [Deep Agents Code ACP connector](https://github.com/langchain-ai/deepagents/tree/main/libs/acp#deep-agents-code)

Install the Python CLI with ACP support using
`uv tool install -U deepagents-code --with deepagents-acp`. Put `dcode` on
`PATH` and configure credentials for its selected provider.

```bash
acpx deepagents exec 'summarize this repository'
```

The [JavaScript DeepAgents adapter](https://reference.langchain.com/javascript/deepagents-acp/ide-integration)
has its own launcher. On Unix, run
`acpx --agent 'npx -y deepagents-acp' exec 'summarize this repository'`, or
configure a [custom agent](../docs/custom-agents.md) with structured argv.
