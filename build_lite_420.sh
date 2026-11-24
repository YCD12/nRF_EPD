#!/bin/bash
set -e
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -s)" in
  CYGWIN*|MINGW*|MSYS*)
    cd "$SCRIPT_DIR"
    MSYS2_ARG_CONV_EXCL='*' exec cmd.exe /d /c build_lite_420.bat "$@"
    ;;
esac
exec bash "$SCRIPT_DIR/build_lite.sh" --420 "$@"
