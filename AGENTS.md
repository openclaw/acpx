# AGENTS.md — acpx

Keep `acpx` a small, composable ACP client for agents, orchestrators, and
harnesses, not an orchestration layer. Use ACP, not PTY scraping or adapter
workarounds. Read [VISION.md](VISION.md) before changing behavior or conventions.
Treat CLI flags, keywords, naming, data models, config, session records, runtime
exports, and output as public contracts. Favor stable conventions over convenience.

See [usage](README.md), [CLI reference](docs/CLI.md), [agent guidance](skills/acpx/SKILL.md),
and [contribution requirements](CONTRIBUTING.md).

Omit explanatory source comments by default. Use clear names and code to
express intent, and test important invariants. An explicit resume after a
disconnect must reuse the requested ACP session ID or fail without creating
a replacement.

When removing comments, preserve documentation, licenses, legal notices,
shebangs and machine-readable directives, including compiler, build, lint,
type and coverage annotations. Remove blank lines and trailing spaces left by
the deleted comments.

## Repo

- GitHub: `https://github.com/openclaw/acpx`
- npm: `https://www.npmjs.com/package/acpx`
- Default branch: `main`
- Runtime: Node.js `>=22.13.0`
- Source builds: Node.js `^22.22.1 || ^24.11.0 || >=26.0.0` (lint-staged sets the Node 22 minimum; tsdown excludes Node 25).
- Package manager: `pnpm@11.28.12` (CI reads the pin from `package.json`).
- Clean Node 22 setups can have stale Corepack signing keys; install pnpm
  with `npm install -g pnpm@11.28.12` if `corepack prepare` fails.

## Workflow changes

- Keep judgment and policy in existing ACP prompts. Add a node only for a distinct
  execution, timeout, artifact collection, or capability boundary.
- Preserve persistent sessions across steps. On disconnect, reconnect and use
  `session/load` for the same session. Fail clearly if it cannot resume; never
  silently start a replacement.

## Setup

Install dependencies:

```bash
pnpm install
```

Run the CLI from source:

```bash
pnpm run dev -- --help
```

Build the distributable CLI:

```bash
pnpm run build
node dist/cli.js --help
```

Published install/use:

```bash
npm install -g acpx@latest
# or
npx acpx@latest --help
```

## When To Run Checks

Use `pnpm run dev -- ...` and the smallest relevant test while iterating.
For runtime or test changes, start with `pnpm run test`.
Before pushing, opening, or updating a PR:

- Run `pnpm run check` for `src/**`, `test/**`, `scripts/**`, package metadata,
  workflows, and `AGENTS.md` (not docs-only in CI). Always run it for changes to
  flags, config, output, registry names, sessions, queueing, or persistence.
  For CLI flags also run `pnpm run mutate`.
- Run `pnpm run check:docs` for documentation, including `README.md`, `docs/**`,
  and `CONTRIBUTING.md`. Run both checks for mixed changes. For Markdown outside
  the docs script, also run `pnpm exec oxfmt --check` and `pnpm exec markdownlint-cli2`
  on each changed file.
- Exercise the affected built CLI or public runtime and record commands and results.
  Follow the [PR checklist](CONTRIBUTING.md#before-opening-a-pull-request) for
  visual evidence, CI, and review.

## Slophammer Policy

Slophammer standards for this TypeScript library are declared in
[`slophammer.yml`](slophammer.yml). When applying or reviewing those standards,
start from the upstream Slophammer agent entrypoint:
`/home/bob/repos/slophammer/docs/AGENT_ENTRYPOINT.md` when it is available
locally, or
`https://raw.githubusercontent.com/dutifuldev/slophammer/refs/heads/main/docs/AGENT_ENTRYPOINT.md`
otherwise.

The enforceable local constraints are:

- `pnpm run lint` must keep type-aware Oxlint enabled for `src/` and reject
  explicit `any`, unsafe assignments, unsafe calls, unsafe member access, and
  unsafe returns.
- `pnpm run test:coverage` must keep the declared `85` line, branch,
  function, and statement coverage gates for the current flows/runtime coverage
  target. Do not describe this as whole-repository coverage unless the command
  actually gates all `src/**` files at the same threshold.
- `pnpm run mutate` runs Stryker against the current mutation target declared in
  `slophammer.yml`.
- `slophammer.yml` uses the Slophammer v0.3+ TypeScript policy schema:
  `coverage.threshold: 85`, `complexity.max: 8`, zero production DRY findings
  for `src/`, mutation targets, and import dependency boundaries.
- CI must run the published checker's direct dependency-boundary rule. `rules`
  and `dry` alone are not a dependency-boundary gate.

CI runs the published Slophammer TypeScript checker with `@latest` so the
policy check tracks the current Slophammer release without adding Slophammer as
a package dependency. For manual parity with CI, run:

```bash
pnpm dlx slophammer-ts@latest rules --format text
pnpm dlx slophammer-ts@latest dry .
pnpm dlx slophammer-ts@latest check . --only ts.dependency-boundaries-required
```

Do not add `slophammer-ts` to `package.json`. `slophammer-ts check .` is
intentionally not part of `pnpm run check` yet. The published checker still
assumes ESLint, Prettier, Vitest, strict `tsconfig` conventions, and treats
`examples/flows/replay-viewer` as a separate TypeScript project. Do not claim
the full Slophammer checker passed unless `slophammer-ts check .` actually ran
cleanly.

## Documentation Policy

- Order multi-agent examples `pi`, `openclaw`, `codex`, `claude`, `gemini`,
  `cursor`, `copilot`, then any others. Fix violations before merge.
- Keep landing docs such as `README.md` and `docs/CLI.md` impartial. Only the
  first four may have named examples or harness-specific details; only `pi`
  then `openclaw` may lead. No promotions. The only exceptions are the built-in
  table in `README.md` and list in `agents/README.md`: keep both exhaustive,
  factual, and neutral, without highlighting other harnesses.
- Put other harness details under `agents/`. For any addition, removal, rename,
  or material change to a built-in harness, harness-specific workflow, or
  harness-facing behavior, update [the acpx skill](skills/acpx/SKILL.md) and
  its capitalized
  `agents/{Agent}.md` guide in the same PR. Create the guide if missing;
  do not merge out-of-sync docs.
- Never put adapter package versions or semver ranges in docs. Pin only in code,
  config, or release logic.

## Common Commands

- `pnpm run build` — build the distributable CLI
- `pnpm run test` — local test run without coverage gate
- `pnpm run test:coverage` — CI-equivalent test run with coverage thresholds
- `pnpm run typecheck` — TypeScript typecheck
- `pnpm run lint` — source linting plus persisted-key casing checks
- `pnpm run format:check` — formatting check
- `pnpm run mutate` — Stryker mutation check for the configured target
- `pnpm run check` — format, lint, typecheck and build the CLI and replay viewer, then run coverage
- `pnpm run check:docs` — check docs formatting, lint Markdown, and build the docs site
- `pnpm run perf:report` — performance reporting helper

## Commit And Pull Request Guidelines

- Keep commits focused and action-oriented. Use conventional PR titles (`feat:`,
  `fix:`, `docs:`, `chore:`, `refactor:`, `test:`), not agent markers. Put any AI
  disclosure in the description. Reference PRs with full URLs or Markdown links,
  e.g. [#123](https://github.com/openclaw/acpx/pull/123), not bare numbers.
- For non-trivial code, follow [independent review](CONTRIBUTING.md#independent-review)
  before requesting review, final handoff, or merge. Reuse equivalent completed
  ClawSweeper coverage of the final diff (P0–P2); otherwise run local AutoReview.
- Run `/reviewpr` before [the required `/landpr` process](.pi/prompts/landpr.md).
  Bug fixes need symptom evidence (repro, log, or failing test), verified root
  cause with file and line, a fix on that path, and a regression test or manual
  proof explaining why a test was infeasible. Issue text, PR text, and AI
  rationale alone are insufficient.
- Maintainers append user-facing changes in the same PR under
  [CHANGELOG.md](CHANGELOG.md) → `## Unreleased` → `### Changes`, `### Breaking`,
  or `### Fixes`. Credit once with `Thanks @author`. Skip internal process and
  meta notes, and test-only changes unless user-visible or explicitly requested.

## Fundamental acpx Calls

Use these examples when you need the most basic `acpx` flows while developing
or validating the CLI:

```bash
acpx codex sessions new
acpx codex 'fix the failing test'
acpx codex prompt 'rewrite AGENTS.md for contributors'
acpx codex exec 'summarize this repo'
acpx exec 'summarize this repo'                  # defaults to codex
acpx codex sessions list
acpx codex sessions show
acpx codex status
acpx codex cancel
acpx codex sessions new --name docs
acpx codex -s docs 'rewrite CLI docs'
acpx config show
acpx config init
acpx --format json codex exec 'review changed files'
```

## CI

CI lives in [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

- Pull requests and pushes run against `main`
- CI first detects change scope
- Docs-only changes skip the code matrix
- Docs changes run the `Docs` job via `pnpm run check:docs`
- Non-doc changes run:
  - `pnpm run format:check`
  - `pnpm run typecheck`
  - `pnpm run lint`
  - `pnpm run build`
  - `pnpm run mutate`
  - `pnpm run test:coverage`
- CI installs dependencies with `pnpm install --frozen-lockfile`
- CI uses Node 24 by default; tests run on Node 22, 24, and 26, with coverage on Node 22.
- The build job also typechecks and builds the replay viewer.
- Mutation tests run the existing CLI flag suite directly through `tsx`, without rebuilding the test tree for each mutant.

## Release / CD

Release automation lives in [`.github/workflows/release.yml`](.github/workflows/release.yml).

- Releases run when an authorized `vX.Y.Z` tag is pushed
- Run the workflow with `dry_run: true` on the release-prep merge commit first; dispatch cannot publish
- Follow [`docs/releasing.md`](docs/releasing.md) for release preparation and verification
- The workflow installs dependencies with `pnpm install --frozen-lockfile`
- It validates `package.json` release metadata before publishing
- It validates that the tag matches `package.json` version and that the tagged commit is on `main`
- It runs `pnpm run lint`, `pnpm run typecheck`, and `pnpm run build`
- The build job packages the release without publishing authority
- The publish job requires the `stable-release` environment gate and publishes
  the verified build artifact to npm with trusted publishing and provenance
- Maintainers release directly through this repository's GitHub Actions workflow;
  no external release service is required
- Repository administrators can create release tags; the separate tag
  immutability rules still prevent updating or deleting published tags

The release workflow currently requires these `package.json` values:

- `author`: `OpenClaw Team <dev@openclaw.ai>`
- `repository.url`: `https://github.com/openclaw/acpx`

Do not change release metadata or publishing behavior casually.

## Technical References

Source lives in `src/`, Node tests in `test/`, and maintenance and performance
helpers in `scripts/`.

- [`src/cli-core.ts`](src/cli-core.ts) — top-level CLI entrypoint and output policy handling
- [`src/acp/client.ts`](src/acp/client.ts) — ACP client integration
- [`src/cli/config.ts`](src/cli/config.ts) — config loading and defaults
- [`src/agent-registry.ts`](src/agent-registry.ts) — built-in agent names and commands
- [`src/session/execution/runtime.ts`](src/session/execution/runtime.ts) and [`src/session/execution/`](src/session/execution) — shared session lifecycle and runtime behavior
- [`src/session/queue/ipc.ts`](src/session/queue/ipc.ts) and [`src/session/queue/ipc-server.ts`](src/session/queue/ipc-server.ts) — queue IPC behavior
- [`test/integration.test.ts`](test/integration.test.ts) — end-to-end CLI expectations
