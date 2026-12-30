# GitLab Duo

- Built-in name: `gitlab-duo`
- Default command: `duo acp`
- Upstream: [GitLab Duo CLI documentation](https://docs.gitlab.com/user/gitlab_duo_cli/use/)

Install the standalone GitLab Duo CLI 10.5.0 or newer and put `duo` on `PATH`.
[Set up authentication](https://docs.gitlab.com/user/gitlab_duo_cli/set_up/)
and use a namespace with GitLab Duo access. GitLab documents ACP as experimental.

```bash
acpx gitlab-duo exec 'summarize this repository'
```
