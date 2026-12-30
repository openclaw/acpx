# BLACKBOX AI

- Built-in name: `blackbox`
- Default command: `blackbox --experimental-acp`
- Upstream: [BLACKBOX AI ACP setup](https://docs.blackbox.ai/features/blackbox-cli/acp-integration)

Install a BLACKBOX CLI release with `--experimental-acp` support and put `blackbox` on `PATH`. The published [`@blackbox_ai/blackbox-cli` 1.0.2 package](https://www.npmjs.com/package/@blackbox_ai/blackbox-cli/v/1.0.2) provides this command. Follow the upstream guide to configure authentication for the adapter.

```bash
acpx blackbox exec 'summarize this repository'
```
