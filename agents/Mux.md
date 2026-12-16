# Mux

- Built-in name: `mux`
- Default command: `npx -y --package=mux -- mux acp` via an ACPX-owned npm range
- Upstream: https://mux.coder.com/integrations/acp
- Sessions and export archives saved under earlier default commands are migrated to the current command automatically.

`acpx mux` starts coder/mux through its ACP stdio bridge (`mux acp`). `mux acp` auto-starts an in-process mux server, so a separate `mux server` is not required.

Mux is now published as Xum. The `mux` npm package and `mux` command forward to Xum. On first start it moves `~/.mux` to `~/.xum` and links `~/.mux` to it, so sessions saved by earlier mux releases still load. A session that was never prompted may not be saved, so loading it later can fail.

Configure at least one model provider before prompting (for example `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY`); see https://mux.coder.com/config/providers. When using direct provider keys, make sure mux route priority includes `direct` before providers you have not authenticated. To target a remote mux server, override the command with `mux acp --server-url <url> --auth-token <token>` (or set `XUM_SERVER_URL` / `XUM_SERVER_AUTH_TOKEN`; `MUX_SERVER_URL` is still read).
