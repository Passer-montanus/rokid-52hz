#!/bin/sh
# Run explicitly on the demo Mac, after preparing the existing vision venv.
# No model file, Python module or credentials are packaged in the AIX.
set -eu
umask 077
cd "$(dirname "$0")/.."
python=.private/python/bin/python
target=.private/asr
test -x "$python" || { echo '请先准备视觉识别的 Python 环境。' >&2; exit 1; }
mkdir -p "$target"
chmod 700 "$target"
uv pip install --python "$python" --target "$target/runtime" --no-deps \
  'sherpa-onnx==2.0.4' 'sherpa-onnx-core==2.0.4'
download_sensevoice_file() {
  file="$target/$1"
  if test -f "$file" && printf '%s  %s\n' "$2" "$file" | shasum -a 256 -c -; then return; fi
  tmp=$(mktemp "$target/download-XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  curl --proto '=https' --proto-redir '=https' --fail --location --connect-timeout 15 --max-time 480 --retry 2 \
    --output "$tmp" "https://modelscope.cn/models/WEAAEW/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/master/$1"
  printf '%s  %s\n' "$2" "$tmp" | shasum -a 256 -c -
  mv "$tmp" "$file"
  trap - EXIT
}
download_sensevoice_file model.int8.onnx c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51
download_sensevoice_file tokens.txt f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc
dd if=/dev/zero bs=32000 count=1 2>/dev/null | "$python" -I -B native/transcribe.py >/dev/null
echo '本机语音转写已就绪。'
