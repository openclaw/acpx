# Oh My Pi

- Built-in name: `omp`
- Default command: `omp acp`
- Upstream: [Oh My Pi](https://github.com/can1357/oh-my-pi)

Install Oh My Pi and put `omp` on `PATH`. Configure provider credentials and
models in Oh My Pi. ACPX launches the installed CLI and uses the model IDs it
advertises for that profile.

```bash
acpx omp exec 'summarize this repo'
acpx omp sessions new --name review
acpx omp -s review 'review the latest changes'
```

Model availability depends on the [active profile and provider configuration](https://github.com/can1357/oh-my-pi/blob/main/docs/models.md).
A profile without a configured provider can initialize an ACP connection without
offering a model for prompts.
