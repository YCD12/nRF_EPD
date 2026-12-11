#!/bin/bash
# lite profile GCC build wrapper (Linux/macOS/Git Bash).
# Full build entry points stay build.sh/build.bat.
#
# Usage: bash build_lite.sh [build|firmware|compile|clean|test|size|memory|info]
# Default: build (host tests + firmware + versioned full HEX and OTA ZIP).
set -e

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$SCRIPT_DIR"

case "$(uname -s)" in
  CYGWIN*|MINGW*|MSYS*)
    MSYS2_ARG_CONV_EXCL='*' exec cmd.exe /d /c build_lite.bat "$@"
    ;;
esac

LITE_PROFILE=lite
LITE_OUTPUT=_build_lite
WRAPPER=build_lite.sh
if [[ "${1:-}" == "--420" ]]; then
  LITE_PROFILE=lite-420-ssd1619
  LITE_OUTPUT=_build_lite_420
  WRAPPER=build_lite_420.sh
  shift
elif [[ "${1:-}" == "--420-bw" ]]; then
  LITE_PROFILE=lite-420-ssd1619-bw
  LITE_OUTPUT=_build_lite_420_bw
  WRAPPER=build_lite_420_bw.sh
  shift
fi

ACTION="${1:-build}"
if [[ $# -gt 0 ]]; then shift; fi
if [[ $# -gt 0 ]]; then
  echo "Extra make arguments are not accepted by the lite wrapper." >&2
  exit 2
fi

case "$ACTION" in
  build|firmware) MAKE_TARGET=build_lite_release ;;
  compile)  MAKE_TARGET=release_lite ;;
  clean)    MAKE_TARGET=clean ;;
  test)     MAKE_TARGET=host_test ;;
  size|memory|info|nrf52811_xxaa) MAKE_TARGET="$ACTION" ;;
  *)
    echo "Usage: $WRAPPER [build|firmware|compile|clean|test|size|memory|info]" >&2
    exit 2
    ;;
esac

echo "========================================="
echo " Lite profile ($LITE_PROFILE, target=$MAKE_TARGET)"
echo " output: $LITE_OUTPUT/"
echo "========================================="
exec make -f Makefile.nRF52_linux "PROFILE=$LITE_PROFILE" "OUTPUT_DIRECTORY=$LITE_OUTPUT" "$MAKE_TARGET"
