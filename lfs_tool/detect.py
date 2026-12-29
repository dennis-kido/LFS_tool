"""Detect whether a customer file is CSV, JSON, or TXT."""

from __future__ import annotations

import csv
import io
import json
import re
from pathlib import Path

CSV_SUFFIXES = {".csv"}
# .ndjson and .jsonl are accepted as JSON variants.
SUPPORTED_SUFFIXES = {".csv", ".json", ".ndjson", ".jsonl", ".txt"}
UNSUPPORTED_MESSAGE = "Unsupported file. Please upload a CSV, JSON, or TXT file."

# Leading bytes of common binary formats. Formats not listed here are caught
# by the control-character check on the decoded content.
BINARY_SIGNATURES = (
    b"%PDF-",
    b"\x89PNG\r\n\x1a\n",
    b"\xff\xd8\xff",  # JPEG
    b"GIF87a",
    b"GIF89a",
    b"II*\x00",  # TIFF
    b"MM\x00*",
    b"PK\x03\x04",  # ZIP, DOCX, XLSX, PPTX, ODF
    b"PK\x05\x06",
    b"PK\x07\x08",
    b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1",  # DOC, XLS, PPT
    b"\x1f\x8b\x08",  # gzip
    b"7z\xbc\xaf\x27\x1c",
    b"Rar!\x1a\x07",
    b"\xfd7zXZ\x00",
    b"\x28\xb5\x2f\xfd",  # zstd
    b"\x7fELF",
    b"\x1a\x45\xdf\xa3",  # Matroska / WebM
    b"SQLite format 3\x00",
    b"!<arch>\n",
)

# Unusual control characters. Tab, line breaks, form feed, and ESC (ANSI
# colors, ISO-2022) are ordinary text. NUL is always treated as binary.
_CONTROL_RE = re.compile(r"[\x01-\x08\x0e-\x1a\x1c-\x1f\x7f]")
_PDF_RE = re.compile(r"%PDF-[0-9]\.[0-9]")
_DOCUMENT_RE = re.compile(r"\{\\rtf|%!PS-")
_MARKUP_RE = re.compile(
    r"<\?xml[ \t\r\n]"
    r"|<!doctype[ \t\r\n]+(?:html|svg)"
    r"|<(?:html|svg)(?:[ \t\r\n>/]|\Z)"
)
_LEADING = " \t\r\n\x0b\x0c\ufeff"
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


class UnsupportedFileError(ValueError):
    """Raised when a file is not a supported CSV, JSON, or TXT file."""

    def __init__(self) -> None:
        super().__init__(UNSUPPORTED_MESSAGE)


def file_suffix(path: str | Path) -> str:
    name = re.split(r"[/\\]", str(path))[-1]
    dot = name.rfind(".")
    if dot <= 0:
        return ""
    return name[dot:].translate(_ASCII_LOWER)


def check_extension(path: str | Path) -> str:
    suffix = file_suffix(path)
    if suffix not in SUPPORTED_SUFFIXES:
        raise UnsupportedFileError()
    return suffix


def decode_customer_bytes(raw: bytes) -> str:
    """Decode UTF-8, UTF-16, UTF-32, or a legacy 8-bit encoding.

    Raises ``UnsupportedFileError`` for known binary formats and for
    undecodable Unicode.
    """
    if raw.startswith(BINARY_SIGNATURES):
        raise UnsupportedFileError()

    # UTF-32 comes first because its little-endian BOM begins like UTF-16's.
    for bom, encoding in (
        (b"\xff\xfe\x00\x00", "utf-32-le"),
        (b"\x00\x00\xfe\xff", "utf-32-be"),
        (b"\xff\xfe", "utf-16-le"),
        (b"\xfe\xff", "utf-16-be"),
    ):
        if raw.startswith(bom):
            return _decode_strict(raw[len(bom):], encoding)

    guessed = _guess_utf16(raw)
    if guessed:
        return _decode_strict(raw, guessed)

    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        # Legacy encodings such as Windows-1252 keep ASCII object IDs intact.
        return raw.decode("latin-1")


def _decode_strict(raw: bytes, encoding: str) -> str:
    try:
        return raw.decode(encoding)
    except UnicodeDecodeError:
        raise UnsupportedFileError() from None


def _guess_utf16(raw: bytes) -> str | None:
    """Recognize UTF-16 without a BOM from the zero bytes beside ASCII."""
    if len(raw) < 4 or len(raw) % 2:
        return None
    sample = raw[:4096]
    pairs = len(sample) // 2
    even_zeros = sample[0::2].count(0)
    odd_zeros = sample[1::2].count(0)
    if odd_zeros * 10 >= pairs * 3 and even_zeros * 20 <= pairs:
        return "utf-16-le"
    if even_zeros * 10 >= pairs * 3 and odd_zeros * 20 <= pairs:
        return "utf-16-be"
    return None


def _check_content(text: str) -> None:
    if "\x00" in text:
        raise UnsupportedFileError()
    # Tolerate the odd stray control character in an otherwise readable file.
    if len(_CONTROL_RE.findall(text)) * 100 > len(text):
        raise UnsupportedFileError()

    body = text.lstrip(_LEADING)
    head = body[:1024]
    if _PDF_RE.match(head) or _DOCUMENT_RE.match(head):
        raise UnsupportedFileError()
    # PDF readers accept a header anywhere in the first 1024 bytes.
    if _PDF_RE.search(head) and "%%EOF" in text[-1024:]:
        raise UnsupportedFileError()

    markup = head.translate(_ASCII_LOWER)
    while markup.startswith("<!--"):
        end = markup.find("-->", 4)
        if end == -1:
            break
        markup = markup[end + 3:].lstrip(_LEADING)
    if _MARKUP_RE.match(markup):
        raise UnsupportedFileError()


def detect_format(path: str | Path, text: str) -> str:
    """Return ``csv``, ``json``, or ``txt``.

    Raises ``UnsupportedFileError`` when the extension or the content is not
    one of those formats. Among the supported formats, content is preferred
    over the filename and the extension is a hint when content is ambiguous.
    """
    suffix = check_extension(path)
    _check_content(text)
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
