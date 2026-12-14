#!/bin/zsh -f
# Finder always starts the local simulator. No shell setup or package install.
set -eu
cd -P -- "${0:A:h}/.." || { print -u2 '找不到鲸遇源码目录。'; exit 1; }
path=($path /opt/homebrew/bin /usr/local/bin)
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0])>=22?0:1)'; then
  print -u2 '打开鲸遇需要 Node.js 22 或更高版本。准备好后请重新打开。'
  exit 1
fi
if [[ ! -f scripts/jingyu.mjs || ! -d node_modules ]]; then
  print -u2 '缺少鲸遇启动文件或本机依赖。请检查本项目 src 目录。'
  exit 1
fi
if (( $# == 0 )); then
  exec node scripts/jingyu.mjs
elif (( $# == 1 )) && [[ "$1" == '--no-open' ]]; then
  exec node scripts/jingyu.mjs --no-open
else
  print -u2 '此入口只启动鲸遇本机双端演示。'
  exit 1
fi
