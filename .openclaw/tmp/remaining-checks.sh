#!/usr/bin/env bash
set -uo pipefail
echo "HEAD $(git rev-parse HEAD)"
test "$(git rev-parse HEAD)" = 6ce4ba192588d9a44bfe48a6b9bb912ee6405879 || exit 1
git diff --exit-code HEAD || exit 1
mkdir -p .crabbox/proof .crabbox/logs
mv .openclaw/tmp/image-peer.mjs .openclaw/tmp/image-proof.mjs .crabbox/proof/
node --version
pnpm --version
pnpm install --frozen-lockfile || exit 1
pnpm run check > .crabbox/logs/check.log 2>&1
a=$?
echo "CHECK_EXIT=$a"
tail -40 .crabbox/logs/check.log
if [ "$a" = 0 ]; then
 node .crabbox/proof/image-proof.mjs head > .crabbox/logs/cli-proof.log 2>&1
 b=$?
 echo "CLI_PROOF_EXIT=$b"
 cat .crabbox/logs/cli-proof.log
else
 b=1
 touch .crabbox/logs/cli-proof.log
fi
python3 - <<'PYB'
import gzip,json,pathlib
files=list(pathlib.Path('dist').glob('*'))
js=[p for p in files if p.suffix=='.js']
dts=[p for p in files if p.name.endswith('.d.ts')]
print('BUNDLE_SIZE '+json.dumps({'label':'head','js_bytes':sum(p.stat().st_size for p in js),'js_gzip_bytes':sum(len(gzip.compress(p.read_bytes(),mtime=0)) for p in js),'dts_bytes':sum(p.stat().st_size for p in dts),'js_files':len(js),'dts_files':len(dts)}))
PYB
echo "summary check=$a cli=$b"
test "$a" = 0 && test "$b" = 0
