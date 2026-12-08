#!/usr/bin/env bash
set -uo pipefail
echo "HEAD $(git rev-parse HEAD)"
test "$(git rev-parse HEAD)" = 6ce4ba192588d9a44bfe48a6b9bb912ee6405879 || exit 1
node --version
pnpm --version
pnpm install --frozen-lockfile || exit 1
mkdir -p .openclaw/tmp/results
pnpm run check > .openclaw/tmp/results/check.log 2>&1 & check=$!
(pnpm run check:docs && pnpm exec oxfmt --check CHANGELOG.md && pnpm exec markdownlint-cli2 CHANGELOG.md) > .openclaw/tmp/results/docs.log 2>&1 & docs=$!
(pnpm run mutate && pnpm dlx slophammer-ts@latest rules --format text && pnpm dlx slophammer-ts@latest dry . && pnpm dlx slophammer-ts@latest check . --only ts.dependency-boundaries-required) > .openclaw/tmp/results/policy.log 2>&1 & policy=$!
wait "$check"; a=$?; echo "CHECK_EXIT=$a"; tail -35 .openclaw/tmp/results/check.log
wait "$docs"; b=$?; echo "DOCS_EXIT=$b"; tail -15 .openclaw/tmp/results/docs.log
wait "$policy"; c=$?; echo "POLICY_EXIT=$c"; tail -25 .openclaw/tmp/results/policy.log
if [ "$a" = 0 ]; then
  node .openclaw/tmp/image-proof.mjs head > .openclaw/tmp/results/cli-proof.log 2>&1
  d=$?
  echo "CLI_PROOF_EXIT=$d"
  cat .openclaw/tmp/results/cli-proof.log
else
  d=1
fi
base="$(mktemp -d)"
git worktree add --detach "$base" 5cd2309f1b546ef231c084dc5914af5cef7e9ab1 || exit 1
cp test/client.test.ts "$base/test/client.test.ts"
ln -s "$PWD/node_modules" "$base/node_modules"
(cd "$base" && node --import tsx --test --test-name-pattern 'omits only optional images' test/client.test.ts) > .openclaw/tmp/results/main-regression.log 2>&1
e=$?
echo "MAIN_REGRESSION_EXIT=$e"
tail -30 .openclaw/tmp/results/main-regression.log
echo "BASE_BUNDLE_BUILD"
base_log="$PWD/.openclaw/tmp/results/base-build.log"
(cd "$base" && pnpm run build > "$base_log" 2>&1)
f=$?
echo "BASE_BUILD_EXIT=$f"
python3 - "$base/dist" "$PWD/dist" <<'PYB'
import gzip,json,pathlib,sys
for label,root in zip(['main','head'],sys.argv[1:]):
    files=list(pathlib.Path(root).glob('*'))
    js=[p for p in files if p.suffix=='.js']
    dts=[p for p in files if p.name.endswith('.d.ts')]
    print('BUNDLE_SIZE '+json.dumps({'label':label,'js_bytes':sum(p.stat().st_size for p in js),'js_gzip_bytes':sum(len(gzip.compress(p.read_bytes(),mtime=0)) for p in js),'dts_bytes':sum(p.stat().st_size for p in dts),'js_files':len(js),'dts_files':len(dts)}))
PYB
git worktree remove --force "$base"
echo "BUNDLE_BYTES"
find dist -maxdepth 1 -type f -printf '%f %s\n' | sort
printf 'summary check=%s docs=%s policy=%s cli=%s main_regression=%s\n' "$a" "$b" "$c" "$d" "$e"
test "$a" = 0 && test "$b" = 0 && test "$c" = 0 && test "$d" = 0 && test "$e" != 0 && test "$f" = 0
