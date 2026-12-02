#!/bin/bash
# lite profile GCC build wrapper (Linux/macOS/Git Bash).
# Full build entry points stay build.sh/build.bat. Only --420 packages Lite.
#
# Usage: bash build_lite.sh [build|firmware|compile|clean|test|size|memory|info]
# Default: build (firmware + size/memory; host tests run first).
set -e

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$SCRIPT_DIR"

LITE_PROFILE=lite
LITE_OUTPUT=_build_lite
WRAPPER=build_lite.sh
if [[ "${1:-}" == "--420" ]]; then
  LITE_PROFILE=lite-420-ssd1619
  LITE_OUTPUT=_build_lite_420
  WRAPPER=build_lite_420.sh
  shift
fi

ACTION="${1:-build}"
if [[ $# -gt 0 ]]; then shift; fi
if [[ $# -gt 0 ]]; then
  echo "Extra make arguments are not accepted by the lite wrapper." >&2
  exit 2
fi

case "$ACTION" in
  build)    MAKE_TARGET=firmware ;;
  firmware) MAKE_TARGET=firmware ;;
  compile)  MAKE_TARGET=nrf52811_xxaa ;;
  clean)    MAKE_TARGET=clean ;;
  test)     MAKE_TARGET=host_test ;;
  size|memory|info|nrf52811_xxaa) MAKE_TARGET="$ACTION" ;;
  *)
    echo "Usage: $WRAPPER [build|firmware|compile|clean|test|size|memory|info]" >&2
    exit 2
    ;;
esac

if [[ "$LITE_PROFILE" == "lite-420-ssd1619" ]]; then
  case "$MAKE_TARGET" in
    firmware) MAKE_TARGET=build_420 ;;
    nrf52811_xxaa) MAKE_TARGET=release_420 ;;
  esac
fi

echo "========================================="
echo " Lite profile ($LITE_PROFILE, target=$MAKE_TARGET)"
echo " output: $LITE_OUTPUT/nrf52811_xxaa.*"
echo "========================================="
exec make -f Makefile.nRF52_linux "PROFILE=$LITE_PROFILE" "OUTPUT_DIRECTORY=$LITE_OUTPUT" "$MAKE_TARGET"
