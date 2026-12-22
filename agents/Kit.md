# Kit

- Built-in name: `kit`
- Default command: `kit acp --protocol-version 1`
- Upstream: [Kit](https://github.com/speakeasy-api/kit)

[Install Kit](https://github.com/speakeasy-api/kit#install) and check that
`kit --version` works in the shell where you run acpx. On a fresh installation,
run `kit init` to configure persistent credential storage. If your provider
requires sign-in, run `kit auth login <provider>` (for example, `kit auth login openai`).

Review the workspace's `.mcp.json` before launching Kit. Kit can start local MCP
servers from that file at startup and runs its own shell and file tools
without ACP approval. Neither is restricted by `acpx --deny-all`. Use a sandbox
or container for untrusted workspaces.

```bash
acpx kit exec 'summarize this repo'
acpx kit sessions new --name review
acpx kit -s review 'review the latest changes'
acpx kit -s review 'which change should I test first?'
```

acpx starts Kit's native ACP server over stdio. Kit manages model credentials
and its own tools. Run acpx in the workspace you want Kit to work in.

The preset selects ACP v1 explicitly. acpx keys sessions by command, so existing
`kit acp` aliases keep their own sessions and environment settings. Keep using
the alias to continue its sessions.

If an alias already runs `kit acp --protocol-version 1` with a restricted
process environment, keep using it as before. acpx blocks the default `kit`
preset from joining those sessions. To use both names for the same sessions,
configure `agents.kit` with the same command and environment settings as the
alias.
