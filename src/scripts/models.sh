#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p .private/models
cd .private/models
base=https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/6b7c523703ae26e39be4b03774966f8571c7f523
manifest=../../native/model-checksums.txt
get_model_resource() {
  file=${1##*/}
  expected=$(awk -v name="$file" '$2 == name {print $1}' "$manifest")
  test "${#expected}" -eq 64
  verify_download() {
    test -s "$1" && printf '%s  %s\n' "$expected" "$1" | shasum -a 256 -c - >/dev/null 2>&1
  }
  if verify_download "$file"; then return; fi
  if ! verify_download "$file.part"; then
    if test -s "$file.part" && curl -fLsS --proto '=https' --proto-redir '=https' --max-time 900 --connect-timeout 15 --retry 2 -C - "$base/$1" -o "$file.part" && verify_download "$file.part"; then
      :
    else
      curl -fLsS --proto '=https' --proto-redir '=https' --max-time 900 --connect-timeout 15 --retry 2 "$base/$1" -o "$file.part"
    fi
  fi
  verify_download "$file.part" || { echo "$file 校验失败" >&2; return 1; }
  mv "$file.part" "$file"
}
get_model_resource onnx/vision_model_quantized.onnx &
v=$!
get_model_resource onnx/text_model_quantized.onnx &
t=$!
get_model_resource tokenizer.json
get_model_resource preprocessor_config.json
wait "$v"
wait "$t"
shasum -a 256 -c "$manifest"
