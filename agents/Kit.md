# Kit

- Built-in name: `kit`
- Default command: `kit acp --protocol-version 1`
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

The preset selects ACP v1 explicitly. acpx keys sessions by command, so existing
`kit acp` aliases keep their own sessions and environment settings. Keep using
the alias to continue its sessions. If an alias already uses the exact versioned
command, the usual shared-command environment checks apply.
