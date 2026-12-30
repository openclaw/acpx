# Harn

- Built-in name: `harn`
- Default command: `harn serve acp --session-environment inherited`
- Upstream: [Harn](https://harnlang.com/mcp-and-acp.html#closing-and-resuming-sessions)

Install Harn and put `harn` on `PATH`. Configure a model provider in Harn
before sending a prompt. ACPX explicitly selects Harn's inherited session
policy so Harn can use the provider environment you configured. Harn filters
its recognized provider credentials from subprocesses. To change the
environment ACPX passes to Harn, use
[a named profile's environment settings](../docs/custom-agents.md).

```bash
acpx harn sessions new
```

The file-less launcher evaluates prompt text as Harn source. To run ordinary
text prompts through an agent, provide a `.harn` pipeline as the last launch
argument. For example, add this [named profile](../docs/custom-agents.md) to
your ACPX config and use the absolute path to your pipeline:

```json
{
  "agents": {
    "harn": {
      "argv": ["harn", "serve", "acp", "--session-environment", "inherited", "/path/to/agent.harn"]
    }
  }
}
```

The pipeline is responsible for handling the prompt and selecting its model.
