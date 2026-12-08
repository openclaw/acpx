#!/usr/bin/env bash
set -uo pipefail
echo "HEAD $(git rev-parse HEAD)"
test "$(git rev-parse HEAD)" = 6ce4ba192588d9a44bfe48a6b9bb912ee6405879 || exit 1
git diff --exit-code HEAD || exit 1
mkdir -p .crabbox/proof .crabbox/logs
touch .crabbox/logs/main-temp-fixture.log .crabbox/logs/targeted-temp-fixed.log .crabbox/logs/coverage.log .crabbox/logs/cli-proof.log
mv .openclaw/tmp/image-peer.mjs .openclaw/tmp/image-proof.mjs .crabbox/proof/
node --version
pnpm --version
pnpm install --frozen-lockfile || exit 1
temp="$(mktemp -d /tmp/acpx-final-proof.XXXXXX)"
export TMPDIR="$temp" TMP="$temp" TEMP="$temp"
base="$temp/main"
trap 'git worktree remove --force "$base" 2>/dev/null || true; rm -rf "$temp"' EXIT
git worktree add --detach "$base" 5cd2309f1b546ef231c084dc5914af5cef7e9ab1 || exit 1
ln -s "$PWD/node_modules" "$base/node_modules"
(cd "$base" && pnpm run build && pnpm run build:test) > .crabbox/logs/main-build-test.log 2>&1 || { cat .crabbox/logs/main-build-test.log; exit 1; }
mkdir -p "$base/.crabbox/runs/tmp"
(cd "$base" && TMPDIR="$base/.crabbox/runs/tmp" TMP="$base/.crabbox/runs/tmp" TEMP="$base/.crabbox/runs/tmp" node --test --test-name-pattern 'prompt exits with NO_SESSION when no session exists|directory routing outside a repository' dist-test/test/cli.test.js dist-test/test/session-git-scope.test.js) > .crabbox/logs/main-temp-fixture.log 2>&1
a=$?
echo "MAIN_TEMP_FIXTURE_EXIT=$a"
tail -65 .crabbox/logs/main-temp-fixture.log
pnpm run build && pnpm run build:test || exit 1
node --test --test-name-pattern 'prompt exits with NO_SESSION when no session exists|directory routing outside a repository' dist-test/test/cli.test.js dist-test/test/session-git-scope.test.js > .crabbox/logs/targeted-temp-fixed.log 2>&1
b=$?
echo "TARGETED_TEMP_FIXED_EXIT=$b"
cat .crabbox/logs/targeted-temp-fixed.log
coverage="$(node -e "console.log(require('./package.json').scripts['test:coverage'].split(' && ').at(-1))")"
pnpm exec sh -c "$coverage" > .crabbox/logs/coverage.log 2>&1
c=$?
echo "COVERAGE_EXIT=$c"
tail -35 .crabbox/logs/coverage.log
node .crabbox/proof/image-proof.mjs head > .crabbox/logs/cli-proof.log 2>&1
d=$?
echo "CLI_PROOF_EXIT=$d"
cat .crabbox/logs/cli-proof.log
printf 'summary main_temp_fixture=%s targeted=%s coverage=%s cli=%s\n' "$a" "$b" "$c" "$d"
test "$a" != 0 && test "$b" = 0 && test "$c" = 0 && test "$d" = 0
