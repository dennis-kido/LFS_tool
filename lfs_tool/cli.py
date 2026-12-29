"""Command-line interface for the LFS object identifier."""

from __future__ import annotations

import argparse
import sys

from .detect import UnsupportedFileError
from .pipeline import process_file


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="lfs_tool",
        description=(
            "Detect a customer CSV, JSON, or TXT file, convert it to TXT, "
            "and list unique Git LFS objects for deletion review. "
            "This tool does not delete anything."
        ),
    )
    parser.add_argument(
        "input_file",
        help="Path to the customer-sent CSV, JSON, or TXT file",
    )
    parser.add_argument(
        "-o",
        "--output-dir",
        default="lfs-output",
        help="Directory for converted TXT, object list, and report (default: lfs-output)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        result = process_file(args.input_file, args.output_dir)
    except (FileNotFoundError, UnsupportedFileError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except (OSError, ValueError) as exc:
        print(f"Failed to process {args.input_file}: {exc}", file=sys.stderr)
        return 1

    sys.stdout.write(result.report_text())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
