# Contributing to acpx

`acpx` is a lightweight CLI and embeddable client for the Agent Client Protocol.
Read [VISION.md](VISION.md) before proposing a feature or changing a public
interface. Bugs and focused fixes are welcome; discuss larger API or architecture
changes in an [acpx issue](https://github.com/openclaw/acpx/issues) first.

## Development

Use the Node.js source-build versions and pnpm version listed in
[AGENTS.md](AGENTS.md#repo). Install the locked dependencies, then run the CLI:

```bash
pnpm install --frozen-lockfile
pnpm run dev -- --help
```

The source is in `src/`, the Node test suite is in `test/`, and protocol
conformance cases are in `conformance/`. The replay viewer and sample workflows
live in `examples/flows/`. See [AGENTS.md](AGENTS.md) for commands, dependency
boundaries, and repository policies.

## Before opening a pull request

Keep each PR focused on one problem. Explain the trigger, the resulting behavior,
and why the change belongs in acpx. Use a conventional title such as `fix:`,
`refactor:`, or `docs:`. Keep maintainer edits enabled so maintainers can help land
the change.

Start with the smallest relevant test while iterating. Before requesting review:

- For code, tests, scripts, package metadata, workflows, or `AGENTS.md`, run
  `pnpm run check`.
- For documentation changes, run `pnpm run check:docs`; run both commands when
  changing code and docs together. The docs script checks the README, docs site,
  and flow example guides. For other Markdown, also pass each changed file to
  `pnpm exec oxfmt --check` and `pnpm exec markdownlint-cli2`.
- For changes to CLI flags, run `pnpm run mutate` as well.
- Exercise the built CLI or public runtime on the affected path and record the
  commands and results in the PR. Bug fixes should include a regression test.
- For non-trivial code, complete [independent review](#independent-review).
- Ensure CI passes. For visual changes, include before/after screenshots using
  synthetic data and check that the captures contain no secrets or private data.

The CLI, runtime exports, flags, configuration keys, session records, and output
formats are compatibility surfaces. Preserve existing behavior during refactors;
explain intentional behavior changes and update the relevant documentation.
Maintainers add user-facing changelog entries when landing contributions.

## Installed package validation

Run `pnpm run test:package` to build and install an ACPX tarball in a disposable
workspace. The test drives the installed npm executable through session resume,
model replay, streamed output, and JSON errors using the local ACP fixture. CI
runs it on Linux, macOS, and Windows.

## Live provider validation

`pnpm run test:live` builds the distributable CLI and runs a real prompt through
all built-in agent mappings, one at a time. Each agent must return a fresh nonce;
a missing executable, authentication failure, timeout, or wrong response fails
its test. The Cursor selection also retains the structured image check.
The Harn selection sends an inline Harn program and exercises its live ACP
transport without a model provider.

To run a subset on a prepared host:

```bash
ACPX_LIVE_AGENTS=pi,codex,claude pnpm run test:live
```

Install the selected agents and provide their credentials through the environment
before running. Tests use disposable home and workspace directories, so existing
home-based logins are unavailable; use the adapter's supported environment
credentials or credential-directory variable. Do not copy personal profiles into
test fixtures. Agents are real processes; permission denial and disabled client
filesystem/terminal tools do not sandbox them. Run on an isolated host when needed.
Live turns can consume provider quota. This suite stays outside ordinary CI.

This proves built CLI launch, ACP setup, prompt delivery, streamed response, and
one-shot completion. It does not qualify persistent reconnects or every provider
feature. The nightly conformance handshake remains separate protocol smoke proof.

## Independent review

For non-trivial code, contributors and maintainers need one independent review
of the final diff before requesting review, final handoff, or merge. Reuse an
existing completed ClawSweeper review only if it covers that same diff and the
full P0–P2 scope. Do not request or wait for a hosted review.

For unpushed changes or missing, pending, failed, stale, partial, or uncertain
coverage, follow the [shared AutoReview setup](.agents/skills/autoreview/SKILL.md)
and run the isolated helper from this repository:

```bash
python3 "$HOME/.agents/skills/autoreview/scripts/autoreview" --max-priority P2
```

Use branch mode for branch or PR work and commit mode for commits already on
`main`. Allow local `codex review --base ...` up to 30 minutes before declaring
it stuck unless you have stronger evidence than elapsed time.

Verify findings, fix actionable problems, and recheck coverage after edits until
no actionable findings remain on the final diff. Report review findings separately
from `pnpm run check`. Review does not replace tests, approvals, or landing gates.

Shared tooling and its tests live in `openclaw/agent-skills`. If multiple reviewers
are explicitly requested, invoke each separately and assess every result:

```bash
reviewer="$HOME/.agents/skills/autoreview/scripts/autoreview"
python3 "$reviewer" --engine codex --max-priority P2
python3 "$reviewer" --engine claude --max-priority P2
```

Keep `--max-priority P2` for repository closeout. The
[canonical skill](.agents/skills/autoreview/SKILL.md) owns current engine defaults,
isolation, and result contracts. A clean result from one review does not erase a
failure or finding from another.

## Agent documentation

Keep built-in agent documentation and examples consistent with
[AGENTS.md](AGENTS.md#documentation-policy). A change to a built-in agent or its
behavior must update both its `agents/{Agent}.md` guide and
[`skills/acpx/SKILL.md`](skills/acpx/SKILL.md). Shared landing documentation should
remain impartial and follow the repository's example ordering.

## Review follow-through

Handle review conversations on your PR, including automated reviews. After
addressing a finding, reply with the change or evidence and resolve the
conversation. Leave it open when a maintainer or reviewer decision is still
needed. AI-assisted contributions follow the same correctness, testing, and
review expectations as other contributions.

## Reporting bugs and vulnerabilities

File reproducible bugs in [acpx issues](https://github.com/openclaw/acpx/issues).
Include the acpx version, Node.js version, operating system, adapter, command,
expected behavior, and actual result. Remove credentials and private conversation
content from logs and session files before sharing them.

For security vulnerabilities, email **security@openclaw.ai** instead of opening a
public issue. Include the affected acpx version, reproduction steps, demonstrated
impact, and any proposed remediation.
