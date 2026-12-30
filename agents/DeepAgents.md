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

Use [`deepagents-js`](DeepAgentsJs.md) to launch the JavaScript ACP adapter.
