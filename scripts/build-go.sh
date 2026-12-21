#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT/go/ronda-core"
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ../../bin/ronda-core .
printf '%s\n' "built: $ROOT/bin/ronda-core"
wc -c < "$ROOT/bin/ronda-core"
