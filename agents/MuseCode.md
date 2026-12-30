# Muse Code

- Built-in name: `muse-code`
- Default command: `muse acp`
- Upstream: [Muse Code](https://dev.meta.ai/docs/muse-code)

Install Muse Code, put `muse` on `PATH`, and complete its sign-in. Enable the upstream experimental ACP mode by setting `MUSE_EXPERIMENTAL_ACP=on` in the process environment or in the [profile's environment](../docs/custom-agents.md).

```bash
MUSE_EXPERIMENTAL_ACP=on acpx muse-code exec 'summarize this repository'
```
