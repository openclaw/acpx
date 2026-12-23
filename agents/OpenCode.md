# OpenCode

- Built-in name: `opencode`
- Default command: `opencode acp` when `opencode` is on `PATH`, otherwise `npx -y --package=opencode-ai -- opencode acp`
- Upstream: https://opencode.ai

The installed CLI is looked up on the agent's `PATH` once per agent launch; when that `PATH` is missing, empty, or made only of empty segments, the npm command is used. Empty segments are not searched. To always use the npm package, configure an explicit command that differs from the built-in default, such as `npx --yes --package=opencode-ai -- opencode acp`. A command spelled exactly like the built-in default is the built-in and also prefers the installed CLI.

## Embedded inspection

Embedded inspection resolves the installed `opencode acp` entrypoint. An embedding host can pass the returned argv directly to its agent registry override. Install and configure OpenCode before acquiring a model catalog or starting a session.

Inspection performs filesystem lookup only. See [embedded agent discovery](../docs/session-control.md#embedded-agent-discovery) for the registry contract and session lifecycle.

Model discovery with `inspectAgentModels()` is different: it starts OpenCode and
creates an ACP session. OpenCode may retain an empty, untitled native session
after each call; closing the probe does not delete it. Cache the model catalog
or reuse models advertised by an existing session. See [model inspection](../docs/runtime-process-lifecycle.md#inspect-models-without-a-runtime-store)
for the cleanup boundary.
