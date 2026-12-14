#!/bin/zsh -f
set -eu
umask 077
cd -P -- "${0:A:h}"
path=(/opt/homebrew/bin /usr/local/bin $path)
exec node tools/wifi-session.mjs --stop
