"""Convert CSV, JSON, or TXT customer files into plain TXT."""

from __future__ import annotations

import csv
import io
import json
from typing import Any


def convert_to_txt(text: str, detected_format: str) -> str:
    if detected_format == "json":
        return _json_to_txt(text)
    if detected_format == "csv":
        return _csv_to_txt(text)
    if detected_format == "txt":
        return _normalize_txt(text)
    raise ValueError(f"Unsupported format: {detected_format}")


def _normalize_txt(text: str) -> str:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    if normalized and not normalized.endswith("\n"):
        normalized += "\n"
    return normalized


def _csv_to_txt(text: str) -> str:
    stripped = text.lstrip("\ufeff")
    dialect = _csv_dialect(stripped)
    reader = csv.reader(io.StringIO(stripped), dialect)
    values: list[str] = []
    for row in reader:
        for cell in row:
            # Keep every field, including headers and empty cells, so no
            # column that might hold an LFS identifier is dropped.
            values.append(_normalize_txt(cell).rstrip("\n"))
    if not values:
        return ""
    return "\n".join(values) + "\n"


def _csv_dialect(text: str) -> csv.Dialect | type[csv.Dialect]:
    sample = "\n".join(line for line in text.splitlines() if line.strip())[:4096]
    if sample:
        try:
            return csv.Sniffer().sniff(sample, delimiters=",;\t|")
        except csv.Error:
            pass
    return csv.excel


def _json_to_txt(text: str) -> str:
    stripped = text.lstrip("\ufeff").strip()
    documents = _parse_json_documents(stripped)
    values: list[str] = []
    for document in documents:
        _collect_json_values(document, values)
    if not values:
        return ""
    return "\n".join(values) + "\n"


def _parse_json_documents(stripped: str) -> list[Any]:
    try:
        return [json.loads(stripped)]
    except json.JSONDecodeError:
        documents: list[Any] = []
        for line in stripped.splitlines():
            line = line.strip()
            if not line:
                continue
            documents.append(json.loads(line))
        return documents


def _collect_json_values(value: Any, out: list[str]) -> None:
    """Walk nested JSON and keep keys and leaf values.

    Keys are included because some customer exports put OIDs in object keys.
    """
    if isinstance(value, dict):
        for key, nested in value.items():
            out.append(str(key))
            _collect_json_values(nested, out)
        return
    if isinstance(value, list):
        for item in value:
            _collect_json_values(item, out)
        return
    if value is None:
        out.append("null")
        return
    if isinstance(value, bool):
        out.append("true" if value else "false")
        return
    out.append(_normalize_txt(str(value)).rstrip("\n"))
