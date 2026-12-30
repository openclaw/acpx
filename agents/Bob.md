# IBM Bob

- Built-in name: `bob`
- Default command: `bob acp`
- Upstream: [IBM Bob Shell ACP integration](https://bob.ibm.com/docs/shell/features/acp)

Install Bob Shell and put `bob` on `PATH`. Complete Bob's sign-in or use the API
key authentication described in IBM's ACP guide. Before the first ACP session
in a workspace, open `bob` there and approve
[workspace trust](https://bob.ibm.com/docs/shell/features/acp#workspace-trust).

```bash
acpx bob exec 'summarize this repository'
```
