# Kit

- Built-in name: `kit`
- Default command: `kit acp`
- Upstream: [Kit](https://github.com/speakeasy-api/kit)

[Install Kit](https://github.com/speakeasy-api/kit#install) and configure a model
provider in Kit before running acpx. Run `kit --version` from the same shell to
check that the executable is on your `PATH`. For providers that require sign-in,
use `kit auth login <provider>`.

```bash
acpx kit exec 'summarize this repo'
acpx kit sessions new --name review
acpx kit -s review 'review the latest changes'
acpx kit -s review 'which change should I test first?'
```

acpx starts Kit's native ACP server over stdio. Kit manages model credentials
and its own tools. Run acpx in the workspace you want Kit to work in.

## Upgrading an existing Kit alias

If an alias such as `work` already runs `kit acp` with `envAllow`, `envBlock`
or `env`, keep the alias and copy its configuration to `agents.kit` before
using persistent sessions. The built-in `kit` profile inherits the environment
by default. Profiles running the same command share sessions, so acpx rejects
`acpx work sessions ensure` and persistent prompts if their policies differ.

For example, if `work` blocks `GH_TOKEN`, use this configuration in
`~/.acpx/config.json`:

```json
{
  "agents": {
    "work": { "argv": ["kit", "acp"], "envBlock": ["GH_TOKEN"] },
    "kit": { "argv": ["kit", "acp"], "envBlock": ["GH_TOKEN"] }
  }
}
```

Keep the policies equivalent when editing either profile. If the profiles
need different policies, use distinct launcher commands instead.
