"""Tests that only CSV, JSON, and TXT files are accepted."""

from __future__ import annotations

import base64
import codecs
import gzip
import hashlib
import io
import json
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path

from lfs_tool.detect import UNSUPPORTED_MESSAGE, UnsupportedFileError
from lfs_tool.pipeline import process_file

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = ROOT / "samples"

SHA_A = "a" * 64
SHA_B = "b" * 64
TEXT = f"Objects to delete\n{SHA_A}\n{SHA_B}\n"
UNICODE_TEXT = f"Café – 東京 😀\n{SHA_A}\n{SHA_B}\n"


def _zip(member: str) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(member, TEXT)
    return buffer.getvalue()


def _tar() -> bytes:
    buffer = io.BytesIO()
    data = TEXT.encode()
    info = tarfile.TarInfo("objects.txt")
    info.size = len(data)
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


PDF = (
    b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% "
    + SHA_A.encode()
    + b"\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"
)
NOISE = b"".join(hashlib.sha256(bytes([i])).digest() for i in range(32))

# Content that must be rejected even under a supported extension.
UNSUPPORTED_CONTENT = {
    "ascii pdf": PDF,
    "pdf after leading bytes": b"junk\n" + PDF,
    "png": b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + NOISE,
    "jpeg": b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + NOISE,
    "gif": b"GIF89a\x01\x00\x01\x00\x80\x00\x00",
    "webp": b"RIFF\x24\x00\x00\x00WEBPVP8 " + NOISE,
    "bmp": b"BM\x46\x00\x00\x00\x00\x00\x00\x00\x36\x00\x00\x00" + NOISE,
    "docx": _zip("word/document.xml"),
    "xlsx": _zip("xl/workbook.xml"),
    "legacy office": b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + bytes(504),
    "zip": _zip("objects.txt"),
    "gzip": gzip.compress(TEXT.encode()),
    "tar": _tar(),
    "executable": b"MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff" + NOISE,
    "unknown binary": NOISE,
    "control characters": b"\x01\x02\x03\x04abc\x05\x06",
    "truncated utf-16": b"\xff\xfe" + TEXT.encode("utf-16-le") + b"a",
    "invalid utf-32": b"\xff\xfe\x00\x00\xff\xff\xff\x00",
    "rtf": b"{\\rtf1\\ansi " + SHA_A.encode() + b"}",
    "postscript": b"%!PS-Adobe-3.0\n%%Pages: 1\n",
    "html": b"<!DOCTYPE html>\n<html><body>" + SHA_A.encode() + b"</body></html>",
    "html without doctype": b"\n<HTML><body>hello</body></HTML>",
    "xml": b'<?xml version="1.0"?>\n<root>' + SHA_A.encode() + b"</root>",
    "svg": b'<!-- icon -->\n<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    "utf-16 html": ("<html><body>" + SHA_A + "</body></html>").encode("utf-16"),
}

UNSUPPORTED_NAMES = [
    "report.pdf", "report.docx", "sheet.xlsx", "photo.png", "bundle.zip",
    "page.html", "data.xml", "upload.dat", "no-extension", "objects.txt.exe",
]

NDJSON = f'{{"oid":"{SHA_A}"}}\n{{"oid":"{SHA_B}"}}\n'

# (name, content, expected format or None when either CSV or TXT is fine)
SUPPORTED = [
    ("objects.txt", TEXT.encode(), "txt"),
    ("OBJECTS.TXT", TEXT.encode(), "txt"),
    ("crlf.txt", TEXT.replace("\n", "\r\n").encode(), "txt"),
    ("prose.txt", f"Hi team, please delete these, thanks.\n{SHA_A}\n{SHA_B}\nBye\n".encode(), "txt"),
    ("commas.txt", f"{SHA_A},{SHA_B}\n".encode(), None),
    ("rows.txt", f"one, {SHA_A}\ntwo, {SHA_B}\n".encode(), None),
    ("objects.csv", f"name,oid\none,{SHA_A}\ntwo,{SHA_B}\n".encode(), "csv"),
    ("objects.json", json.dumps([SHA_A, SHA_B]).encode(), "json"),
    ("lines.json", NDJSON.encode(), "json"),
    ("lines.ndjson", NDJSON.encode(), "json"),
    ("lines.jsonl", NDJSON.encode(), "json"),
    ("utf8.txt", UNICODE_TEXT.encode(), "txt"),
    ("utf8-bom.txt", UNICODE_TEXT.encode("utf-8-sig"), "txt"),
    ("utf16.txt", UNICODE_TEXT.encode("utf-16"), "txt"),
    ("utf16-le.txt", codecs.BOM_UTF16_LE + UNICODE_TEXT.encode("utf-16-le"), "txt"),
    ("utf16-be.txt", codecs.BOM_UTF16_BE + UNICODE_TEXT.encode("utf-16-be"), "txt"),
    ("utf16-le-nobom.txt", TEXT.encode("utf-16-le"), "txt"),
    ("utf16-be-nobom.txt", TEXT.encode("utf-16-be"), "txt"),
    ("utf32-le.txt", codecs.BOM_UTF32_LE + UNICODE_TEXT.encode("utf-32-le"), "txt"),
    ("utf32-be.txt", codecs.BOM_UTF32_BE + UNICODE_TEXT.encode("utf-32-be"), "txt"),
    ("utf16.csv", f"name\toid\none\t{SHA_A}\ntwo\t{SHA_B}\n".encode("utf-16"), "csv"),
    ("utf16.json", json.dumps({"café": [SHA_A, SHA_B]}, ensure_ascii=False).encode("utf-16"), "json"),
    ("latin1.txt", ("Café\n" + TEXT).encode("latin-1"), "txt"),
    ("cp1252.txt", ("“Café” – 5€\n" + TEXT).encode("cp1252"), "txt"),
    ("shift-jis.txt", ("削除するオブジェクト\n" + TEXT).encode("shift_jis"), "txt"),
    ("gbk.txt", ("需要删除的对象\n" + TEXT).encode("gbk"), "txt"),
    ("iso2022jp.txt", ("削除\n" + TEXT).encode("iso2022_jp"), "txt"),
    ("ansi.txt", f"\x1b[32m{SHA_A}\x1b[0m\n\x1b[32m{SHA_B}\x1b[0m\n".encode(), "txt"),
    ("stray-control.txt", ("\x0c" + "note " * 40 + "\x1a\n" + TEXT).encode(), "txt"),
    ("mentions.txt", f"MZ and BM files mention %PDF-1.4 and <html>\n{TEXT}".encode(), "txt"),
    ("angle.txt", f"<customer@example.com>\n{TEXT}".encode(), "txt"),
]


def _rejected_cases() -> list[tuple[str, str, bytes]]:
    cases = [(name, name, TEXT.encode()) for name in UNSUPPORTED_NAMES]
    for label, content in UNSUPPORTED_CONTENT.items():
        for suffix in (".txt", ".csv", ".json"):
            cases.append((f"{label} as {suffix}", "renamed" + suffix, content))
    return cases


class FileValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def _write(self, name: str, content: bytes) -> Path:
        path = self.tmp / name
        path.write_bytes(content)
        return path

    def test_rejects_unsupported_files_without_writing_output(self) -> None:
        out = self.tmp / "out"
        for label, name, content in _rejected_cases():
            with self.subTest(label):
                with self.assertRaises(UnsupportedFileError) as caught:
                    process_file(self._write(name, content), out)
                self.assertEqual(str(caught.exception), UNSUPPORTED_MESSAGE)
        self.assertFalse(out.exists())

    def test_accepts_supported_files_and_encodings(self) -> None:
        for name, content, expected in SUPPORTED:
            with self.subTest(name):
                result = process_file(self._write(name, content), self.tmp / "out")
                self.assertEqual(result.objects, [SHA_A, SHA_B])
                if expected:
                    self.assertEqual(result.detected_format, expected)

    def test_decodes_unicode_text(self) -> None:
        for encoding in ("utf-8-sig", "utf-16", "utf-32"):
            with self.subTest(encoding):
                path = self._write("unicode.txt", UNICODE_TEXT.encode(encoding))
                result = process_file(path, self.tmp / "out")
                self.assertEqual(result.converted_text, UNICODE_TEXT)

    def test_cli_reports_unsupported_file(self) -> None:
        out = self.tmp / "out"
        for name in ("report.pdf", "report.txt"):
            completed = subprocess.run(
                [sys.executable, "-m", "lfs_tool", str(self._write(name, PDF)), "-o", str(out)],
                cwd=ROOT, check=False, capture_output=True, text=True,
            )
            self.assertEqual(completed.returncode, 1)
            self.assertEqual(completed.stdout, "")
            self.assertEqual(
                completed.stderr.strip(),
                "Unsupported file. Please upload a CSV, JSON, or TXT file.",
            )
        self.assertFalse(out.exists())

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_browser_core_matches_cli(self) -> None:
        cases = [(name, content) for _, name, content in _rejected_cases()]
        cases += [(name, content) for name, content, _ in SUPPORTED]
        cases += [(p.name, p.read_bytes()) for p in sorted(SAMPLES.iterdir())]

        expected = []
        for name, content in cases:
            try:
                result = process_file(self._write(name, content), self.tmp / "out")
                expected.append([result.detected_format, result.converted_text, result.objects])
            except UnsupportedFileError as exc:
                expected.append(str(exc))

        script = """
        const api = require(process.argv[1]);
        const cases = JSON.parse(require("fs").readFileSync(0, "utf8"));
        console.log(JSON.stringify(cases.map(([name, data]) => {
          try {
            const r = api.processCustomerBytes(name, new Uint8Array(Buffer.from(data, "base64")));
            return [r.detectedFormat, r.convertedText, r.objects];
          } catch (err) {
            return err.unsupported ? err.message : "unexpected: " + err.message;
          }
        })));
        """
        payload = json.dumps([[n, base64.b64encode(c).decode()] for n, c in cases])
        completed = subprocess.run(
            ["node", "-e", script, str(ROOT / "lfs-core.js")],
            input=payload, check=True, capture_output=True, text=True, encoding="utf-8",
        )
        actual = json.loads(completed.stdout)
        self.assertEqual(len(actual), len(expected))
        for (name, _), want, got in zip(cases, expected, actual):
            with self.subTest(name):
                self.assertEqual(got, want)


if __name__ == "__main__":
    unittest.main()
