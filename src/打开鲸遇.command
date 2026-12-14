#!/bin/zsh -f
set -eu
umask 077
cd -P -- "${0:A:h}"
path=(/opt/homebrew/bin /usr/local/bin $path)
if ! command -v node >/dev/null || ! node -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major>22||(major===22&&minor>=12)?0:1)'; then
  print -u2 '请安装 Node.js 22.12 或更高版本后再打开鲸遇。'
  exit 1
fi
if [[ ! -x node_modules/.bin/aix || ! -f node_modules/agora-rtc-sdk-ng/package.json || ! -f node_modules/puppeteer-core/package.json ]]; then
  print '首次启动，正在按锁文件准备依赖。'
  npm ci --no-audit --no-fund --ignore-scripts
fi
exec node scripts/stage-v03.mjs --open "$@"
