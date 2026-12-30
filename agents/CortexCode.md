# Cortex Code

- Built-in name: `cortex-code`
- Default command: `cortex acp serve`
- Upstream: [Cortex Code](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-acp)

Install the Snowflake Cortex Code CLI and put `cortex` on `PATH`. Configure a default Snowflake connection, or [override the profile](../docs/custom-agents.md) with `["cortex", "acp", "serve", "-c", "my_connection"]` as its argv. Cortex Code can exit before the ACP handshake if its connection is unavailable.

```bash
acpx cortex-code exec 'summarize this repository'
```
