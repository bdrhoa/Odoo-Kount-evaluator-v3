#!/bin/sh
# Record checksums of every tracked evaluator file (excluding the checksum file itself).
set -eu
cd "$(dirname "$0")"
git ls-files -z | grep -zv '^SHA256SUMS$' | xargs -0 shasum -a 256 > SHA256SUMS
shasum -a 256 -c SHA256SUMS >/dev/null && echo "SHA256SUMS: $(wc -l < SHA256SUMS | tr -d ' ') files verified"
