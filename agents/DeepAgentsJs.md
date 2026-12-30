# Deep Agents JavaScript

- Built-in name: `deepagents-js`
- Default command: `npx -y --package=deepagents-acp -- deepagents-acp`
- Upstream: [Deep Agents JavaScript ACP integration](https://reference.langchain.com/javascript/deepagents-acp/ide-integration)

Install Node.js and npm, then configure credentials for the model the adapter uses. The adapter accepts a launch-time `--model` argument through a [named ACPX profile override](../docs/custom-agents.md).

```bash
acpx deepagents-js exec 'summarize this repository'
```

Use [`deepagents`](DeepAgents.md) for the Python `dcode` launcher.
