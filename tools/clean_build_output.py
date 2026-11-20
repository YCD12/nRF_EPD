"""Clean owned firmware/test outputs while retaining logs and the output root."""
from __future__ import annotations

import argparse
from pathlib import Path
import shutil
import sys
import tempfile
import time


PROJECT_ROOT = Path(__file__).resolve().parents[1]
TARGET = 'nrf52811_xxaa'


def clean_output(output: Path, *, project_root: Path = PROJECT_ROOT) -> int:
    root = project_root.resolve()
    directory = (root / output).resolve()
    if directory == root or not directory.is_relative_to(root):
        raise ValueError(f'Refusing to clean outside a project output directory: {directory}')
    if not directory.exists():
        return 0
    if not directory.is_dir():
        raise ValueError(f'Build output is not a directory: {directory}')

    # Validate the complete removal set before deleting anything. In particular,
    # a redirected object directory must not lead cleanup outside this output.
    entries = [path for path in directory.iterdir() if (
        path.name == TARGET or path.name.startswith((TARGET + '.', TARGET + '-')) or
        path.name in ('host_tests', 'size_sections.txt'))]
    for path in entries:
        resolved = path.resolve()
        if resolved == directory or not resolved.is_relative_to(directory):
            raise ValueError(f'Refusing redirected build artifact: {path} -> {resolved}')

    for path in entries:
        for attempt in range(3):
            try:
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
                else:
                    path.unlink()
                break
            except FileNotFoundError:
                break
            except OSError as error:
                if attempt == 2:
                    name = error.filename or str(path)
                    raise OSError(f'Cannot remove build artifact {name}: {error}. '
                                  'Close tools using this artifact, or check its permissions, then retry.') from error
                time.sleep(0.25)

    # The output root may itself be protected against deletion. Keeping it is
    # fine, but a successful clean must leave a directory compilation can use.
    with tempfile.NamedTemporaryFile(prefix='.clean-write-', dir=directory):
        pass
    return len(entries)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    try:
        count = clean_output(args.output)
    except (OSError, ValueError) as error:
        print(f'Error: {error}', file=sys.stderr)
        return 1
    print(f'Cleaned {count} firmware/test output entries in {args.output}; logs and unrelated files retained.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
