#!/bin/zsh -f
set -eu
umask 077
cd -P -- "${0:A:h}"
path=(/opt/homebrew/bin /usr/local/bin $path)
node tools/wifi-session.mjs --start
/usr/bin/open "$(node tools/wifi-session.mjs --link)"
print '请保持 Mac 与眼镜在同一受信 Wi-Fi，演示结束后双击「停止真机服务」。'
