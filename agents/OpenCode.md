# OpenCode

- Built-in name: `opencode`
- Default command: `opencode acp` when `opencode` is on `PATH`, otherwise `npx -y --package=opencode-ai -- opencode acp`
- Upstream: https://opencode.ai

The built-in launcher looks for the installed CLI once per launch. On POSIX it removes empty entries from the launch `PATH` for both the installed CLI and the npm fallback. If every entry is empty, the npm fallback uses `/usr/bin:/bin`. A missing or blocked `PATH` stays absent. To select a trusted workspace copy on POSIX, name its directory explicitly, for example with `.` in `PATH`. To always use the npm package, configure an explicit command that differs from the built-in default, such as `npx --yes --package=opencode-ai -- opencode acp`. A command spelled exactly like the built-in default is the built-in and also prefers the installed CLI.

The fallback runs in the selected workspace. npm can use a project-local package or an executable in `node_modules/.bin`. Use an explicit trusted executable path when you need to pin the agent.

## Embedded inspection

Embedded inspection resolves the installed `opencode acp` entrypoint and skips the same empty entries. An embedding host can pass the returned argv directly to its agent registry override. Install and configure OpenCode before acquiring a model catalog or starting a session.

Inspection performs filesystem lookup only. See [embedded agent discovery](../docs/session-control.md#embedded-agent-discovery) for the registry contract and session lifecycle.

Model discovery with `inspectAgentModels()` is different: it starts OpenCode and
creates an ACP session. OpenCode may retain an empty, untitled native session
after each call; closing the probe does not delete it. Cache the model catalog
or reuse models advertised by an existing session. See [model inspection](../docs/runtime-process-lifecycle.md#inspect-models-without-a-runtime-store)
for the cleanup boundary.
