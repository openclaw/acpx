# Kimi Code CLI

- Built-in name: `kimi-code`
- Default command: `npx -y --package=@moonshot-ai/kimi-code -- kimi acp`
- Upstream: [Kimi Code CLI ACP reference](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-acp.md)

Install Node.js 24.15.0 or newer and npm. On Windows, install Git for Windows for Git Bash and use Node.js 24.16.0 or newer. See the [upstream setup guide](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/guides/getting-started.md#npm-installation).

Start the npm launcher with `npx -y --package=@moonshot-ai/kimi-code -- kimi` and run `/login` in that terminal UI. ACPX uses the same package. Use [`kimi`](Kimi.md) for the executable on `PATH` and sessions already scoped to `kimi acp`.

```bash
acpx kimi-code exec 'summarize this repository'
```
