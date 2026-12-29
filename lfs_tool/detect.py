"""Detect whether a customer file is CSV, JSON, or TXT."""

from __future__ import annotations

import csv
import io
import json
from pathlib import Path

CSV_SUFFIXES = {".csv"}


def detect_format(path: str | Path, text: str) -> str:
    """Return ``csv``, ``json``, or ``txt``.

    Content is preferred over the filename. The extension is used as a hint
    when the content is ambiguous.
    """
    suffix = Path(path).suffix.lower()
    stripped = text.lstrip("\ufeff").strip()

    if _looks_like_json(stripped):
        return "json"

    if suffix in CSV_SUFFIXES or _looks_like_csv(stripped):
        return "csv"

    return "txt"


def _looks_like_json(stripped: str) -> bool:
    if not stripped:
        return False
    if stripped[0] in "{[":
        try:
            json.loads(stripped)
            return True
        except json.JSONDecodeError:
            return _is_ndjson(stripped)
    if stripped[0] == '"':
        try:
            value = json.loads(stripped)
        except json.JSONDecodeError:
            return _is_ndjson(stripped)
        return isinstance(value, (dict, list, str))
    return _is_ndjson(stripped)


def _is_ndjson(stripped: str) -> bool:
    lines = [line.strip() for line in stripped.splitlines() if line.strip()]
    if len(lines) < 2:
        return False
    parsed_any_container = False
    for line in lines:
        if line[0] not in "{[":
            return False
        try:
            value = json.loads(line)
        except json.JSONDecodeError:
            return False
        if isinstance(value, (dict, list)):
            parsed_any_container = True
        else:
            return False
    return parsed_any_container


def _looks_like_csv(stripped: str) -> bool:
    if not stripped:
        return False
    sample_lines = [line for line in stripped.splitlines() if line.strip()][:20]
    if not sample_lines:
        return False
    # A single line with a delimiter and no JSON braces can still be a CSV row.
    sample = "\n".join(sample_lines)
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
    except csv.Error:
        return False

    reader = csv.reader(io.StringIO(stripped), dialect)
    rows = [row for row in reader if any(cell.strip() for cell in row)]
    if not rows:
        return False

    widths = [len(row) for row in rows]
    if max(widths) < 2:
        return False

    modal = max(set(widths), key=widths.count)
    matching = sum(1 for width in widths if width == modal)
    # Require a stable column count so prose with occasional commas stays TXT.
    return matching >= max(1, int(0.6 * len(widths))) and modal >= 2
