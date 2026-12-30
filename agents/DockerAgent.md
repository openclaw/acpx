# Docker Agent

- Upstream: [Docker Agent ACP setup](https://docs.docker.com/ai/docker-agent/features/acp/)

Install Docker Agent and prepare a [Docker Agent configuration](https://docs.docker.com/ai/docker-agent/configuration/overview/) with a model. Add a [named ACPX profile](../docs/custom-agents.md) that passes the configuration file to the ACP server.

```json
{
  "agents": {
    "docker-agent": {
      "argv": ["docker-agent", "serve", "acp", "/absolute/path/to/agent.yaml"]
    }
  }
}
```

This example uses the standalone `docker-agent` executable. For Docker CLI plugin installations, start the array with `"docker", "agent"` and keep the remaining arguments.

```bash
acpx docker-agent exec 'summarize this repository'
```
