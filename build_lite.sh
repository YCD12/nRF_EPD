#!/bin/bash
# lite profile GCC build wrapper (Linux/macOS/Git Bash).
# Full build entry points stay build.sh/build.bat; this wrapper never builds
# external Flash ERS packages and never produces the full merged HEX.
#
# Usage: ./build_lite.sh [build|firmware|clean|test|size|memory|info]
# Default: build (firmware + size/memory; host tests run first).
set -e

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$SCRIPT_DIR"

ACTION="${1:-build}"
if [[ $# -gt 0 ]]; then shift; fi
if [[ $# -gt 0 ]]; then
  echo "Extra make arguments are not accepted by the lite wrapper." >&2
  exit 2
fi

case "$ACTION" in
  build)    MAKE_TARGET=firmware ;;
  firmware) MAKE_TARGET=firmware ;;
  clean)    MAKE_TARGET=clean ;;
  test)     MAKE_TARGET=host_test ;;
  size|memory|info|nrf52811_xxaa) MAKE_TARGET="$ACTION" ;;
  *)
    echo "Usage: $0 [build|firmware|clean|test|size|memory|info]" >&2
    exit 2
    ;;
esac

echo "========================================="
echo " lite profile (PROFILE=lite, target=$MAKE_TARGET)"
echo " output: _build_lite/nrf52811_xxaa.*"
echo "========================================="
make -f Makefile.nRF52_linux PROFILE=lite "$MAKE_TARGET" "$@"
