Closes #1079

## What Problem This Solves

I reproduced a text follow-up being rejected because it included a screenshot restored from earlier history. On main, every image is required, so a text-only ACP peer rejects the whole turn before receiving `session/prompt`, including after reconnecting to a saved session.

## User Impact

I add the per-image marker `"_meta": { "acpx/optional": true }` for historical images whose omission is acceptable. A connected text-only peer receives the remaining blocks in order. An image-capable peer still receives the original images. Newly attached required images must remain unmarked and still fail when the peer cannot accept them.

I changed CLI behavior, not UI. I made no version, schema, protocol, configuration, or exported SDK type change, and no migration is needed. Callers must mark only optional images; I did not change OpenClaw's consumer in this PR.

## Why This Change Was Made

I kept the decision in `AcpClient.normalizePromptForAgent`, immediately before the existing strict capability check. It uses the current connection's initialization result, not a saved capability snapshot, so direct, resumed, and queue-owned prompts share one decision.

I checked [the deliberate capability guard](https://github.com/openclaw/acpx/pull/335), [structured prompt preservation](https://github.com/openclaw/acpx/pull/103), [image validation](https://github.com/openclaw/acpx/pull/110), [large-media preservation](https://github.com/openclaw/acpx/pull/1059), and [history preview handling](https://github.com/openclaw/acpx/issues/765). I preserve the reasons for those changes: unsupported required media is not sent, malformed media is not silently converted to text, and supported image bytes remain intact.

I ran pr-simplify and kept one shallow filter in the existing owner, one focused regression group, CLI documentation, and the changelog entry. Against main, the diff is four files: production +8/-2, tests +40/-0, docs/changelog +17/-0. The built distributable JavaScript grows by 191 bytes total, or 83 bytes summed gzip; declaration bytes and output-file counts are unchanged. I added no exported API wrapper or UI code.

## Evidence

I compared main `5cd2309f1b546ef231c084dc5914af5cef7e9ab1` with head `6ce4ba192588d9a44bfe48a6b9bb912ee6405879` on AWS Pond Crabbox, Linux x64, Node v24.19.0, pnpm 11.28.12.

- I ran the built `dist/cli.js` against separate real stdio ACP recording processes. On main, an optional restored image with a text-only peer exits 2 with `UNSUPPORTED_PROMPT_CONTENT` and no prompt delivered. On head, direct and resumed turns exit 0 and deliver only the text. A queued follow-up on a busy text-only peer also delivers only the text.
- I changed the peer's advertised capability across reconnects in both directions. Image-capable direct and resumed controls receive the complete original text/image blocks, including image bytes and metadata. Required-only and mixed required/optional prompts still exit 2 without sending a prompt to a text-only peer.
- I ran the new client regression against main and observed its `UnsupportedPromptContentError`; it passes on head in the full suite.
- I ran `pnpm check`. Format, typecheck, lint, build, viewer typecheck/build, and 3,260 tests passed; 16 tests were skipped by the suite. Two existing Git-scope fixtures failed because Crabbox placed their temporary directories inside the repository. I reproduced both failures on unmodified main. I corrected the test environment to use external temporary storage and reran only those two tests: both passed. I changed no test assertion to hide those failures.
- I then ran the previously skipped coverage step separately, which passed all four 85% gates for the repository's selected flows/runtime target: 93.33% lines/statements, 89.28% branches, and 97.78% functions. This is not whole-repository coverage.
- I ran `pnpm check:docs`, separate changelog formatting/Markdown lint, `pnpm mutate` (91.89%, threshold 80), and all three CI Slophammer commands successfully. The dependency-boundary check reports its own partial source scope.
- I obtained a complete isolated Codex autoreview at P0 through P2 on this exact head, with full client/caller context and no findings. I retained the initial scratch-tree preflight failure and the earlier incomplete-context limitation rather than counting either as the final review.
- I released all test leases after their runs. I did not merge, enable auto-merge, or release a package.

I have not tested provider inference or image interpretation; the recording peers prove ACP negotiation and actual wire delivery. I am leaving hosted CI and ClawSweeper qualification pending until their exact-head results arrive.

I worked from @daniel-lxs's report and requested behavior.

## Work sessions

Linked for team reference; these sessions aren’t public.

- [Original discussion with @daniel-lxs](https://team.openclaw.ai/chat/roboclaw/~key/task-acpx-send-restored-images-only-peers-s77b8535e)
- [Implementation and verification](https://team.openclaw.ai/chat/roboclaw/~key/subagent/91f466ce-3ed1-43a0-8dae-d7f55a7996f0)
