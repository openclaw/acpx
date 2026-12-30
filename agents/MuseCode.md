# Muse Code

- Built-in name: `muse-code`
- Default command: `muse acp`
- Upstream: [Muse Code](https://dev.meta.ai/docs/muse-code)

Install Muse Code, put `muse` on `PATH`, and complete its sign-in. Enable the upstream experimental ACP mode by setting `MUSE_EXPERIMENTAL_ACP=on` in the process environment or in the [profile's environment](../docs/custom-agents.md).

If you already configured `muse acp` under another name with its own environment, [give the built-in the same settings](../docs/config.md#keep-sessions-when-a-built-in-name-is-added) to keep using the saved sessions.

```bash
MUSE_EXPERIMENTAL_ACP=on acpx muse-code exec 'summarize this repository'
```
