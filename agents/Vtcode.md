# VT Code

- Built-in name: `vtcode`
- Default command: `vtcode acp`
- Upstream: [VT Code](https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md)

Install VT Code, put `vtcode` on `PATH`, and configure your model provider. Enable the ACP bridge in `vtcode.toml` as documented upstream, or set `VT_ACP_ENABLED=1` and `VT_ACP_ZED_ENABLED=1` in the [profile's environment](../docs/custom-agents.md).

If you already configured `vtcode acp` under another name with its own environment, [give the built-in the same settings](../docs/config.md#keep-sessions-when-a-built-in-name-is-added) to keep using the saved sessions.

```bash
acpx vtcode exec 'summarize this repository'
```
