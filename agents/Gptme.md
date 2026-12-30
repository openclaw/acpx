# gptme

- Built-in name: `gptme`
- Default command: `gptme-acp`
- Upstream: [gptme ACP setup](https://gptme.org/docs/acp.html)

Install the ACP executable with `pipx install gptme-acp` and put it on `PATH`. Set your provider credentials and choose the model with `default` under `[models]` in gptme's configuration. A [named ACPX profile](../docs/custom-agents.md) can also run the upstream `uvx gptme-acp` launcher.

```bash
acpx gptme exec 'summarize this repository'
```
