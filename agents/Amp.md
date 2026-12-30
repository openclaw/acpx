# Amp

- Built-in name: `amp`
- Default command: `amp-acp`
- Upstream: [Amp ACP adapter](https://github.com/tao12345666333/amp-acp)

Install and sign in to [Amp](https://ampcode.com/manual), then install the
[registry-listed Amp adapter](https://github.com/tao12345666333/amp-acp/releases)
and put `amp-acp` on `PATH`. The adapter looks for Amp on `PATH` or at
`AMP_CLI_PATH`. For headless authentication, the adapter supports `AMP_API_KEY`.

```bash
acpx amp exec 'summarize this repository'
```
