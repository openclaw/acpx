# Saetta AI Code

- Built-in name: `saettaai`
- Default command: `saettaai acp`
- Upstream: [Saetta AI Code](https://saettaai.com/code.html), [install guide](https://github.com/saettaai/saetta-ai-code/blob/main/docs/install.md)

Saetta AI Code is closed source and needs a paid Saetta AI plan. Install it, put `saettaai` on `PATH`, and sign in first. `saettaai login` opens the browser; `saettaai login --paste` takes an API key.

```bash
saettaai login
acpx saettaai exec 'summarize this repository'
```

After its first prompt, a saved `acpx saettaai` session resumes with its context over `session/resume`.
