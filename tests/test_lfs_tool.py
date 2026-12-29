"""Tests for format detection, conversion, extraction, and the CLI."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from lfs_tool.convert import convert_to_txt
from lfs_tool.detect import detect_format
from lfs_tool.extract import extract_lfs_objects
from lfs_tool.pipeline import process_file

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = ROOT / "samples"

SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
SHA_C = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
SHA_D = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
SHA_E = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
OID_A = "sha256:" + SHA_A
OID_B = "sha256:" + SHA_B
OID_C = "sha256:" + SHA_C
OID_D = "sha256:" + SHA_D
OID_E = "sha256:" + SHA_E


class DetectFormatTests(unittest.TestCase):
    def test_detects_csv_with_headers_from_content(self) -> None:
        path = SAMPLES / "customer_with_headers.csv"
        self.assertEqual(detect_format(path, path.read_text()), "csv")

    def test_detects_csv_without_headers(self) -> None:
        path = SAMPLES / "customer_without_headers.csv"
        self.assertEqual(detect_format("upload.dat", path.read_text()), "csv")

    def test_detects_nested_json_object(self) -> None:
        path = SAMPLES / "customer_nested.json"
        self.assertEqual(detect_format(path, path.read_text()), "json")

    def test_detects_json_array_without_extension_hint(self) -> None:
        path = SAMPLES / "customer_array.json"
        self.assertEqual(detect_format("customer-upload", path.read_text()), "json")

    def test_detects_ndjson_as_json(self) -> None:
        path = SAMPLES / "customer_ndjson.json"
        self.assertEqual(detect_format("export.txt", path.read_text()), "json")

    def test_detects_txt_pointers(self) -> None:
        path = SAMPLES / "customer_pointers.txt"
        self.assertEqual(detect_format(path, path.read_text()), "txt")

    def test_plain_oid_list_is_txt(self) -> None:
        path = SAMPLES / "customer_oids.txt"
        self.assertEqual(detect_format(path, path.read_text()), "txt")

    def test_csv_extension_is_enough_when_content_is_ambiguous(self) -> None:
        self.assertEqual(detect_format("list.csv", "only-one-column\nsecond-row\n"), "csv")


class ConvertTests(unittest.TestCase):
    def test_csv_conversion_keeps_every_column_value(self) -> None:
        raw = (SAMPLES / "customer_with_headers.csv").read_text()
        converted = convert_to_txt(raw, "csv")
        self.assertIn("path", converted)
        self.assertIn("oid", converted)
        self.assertIn("assets/logo.png", converted)
        self.assertIn(OID_A, converted)
        self.assertIn("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", converted)

    def test_csv_without_headers_keeps_oids(self) -> None:
        raw = (SAMPLES / "customer_without_headers.csv").read_text()
        converted = convert_to_txt(raw, "csv")
        self.assertIn("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", converted)
        self.assertIn(OID_D, converted)

    def test_quoted_pointer_csv_preserves_pointer_lines(self) -> None:
        raw = (SAMPLES / "customer_quoted_pointer.csv").read_text()
        converted = convert_to_txt(raw, "csv")
        self.assertIn("version https://git-lfs.github.com/spec/v1", converted)
        self.assertIn("oid " + OID_A, converted)
        self.assertIn("size 12044", converted)

    def test_nested_json_keeps_nested_oid_fields(self) -> None:
        raw = (SAMPLES / "customer_nested.json").read_text()
        converted = convert_to_txt(raw, "json")
        self.assertIn("northwind", converted)
        self.assertIn(OID_A, converted)
        self.assertIn(OID_B, converted)
        self.assertIn("https://git-lfs.github.com/spec/v1", converted)

    def test_json_array_conversion(self) -> None:
        raw = (SAMPLES / "customer_array.json").read_text()
        converted = convert_to_txt(raw, "json")
        self.assertIn(OID_C, converted)
        self.assertIn(OID_D, converted)

    def test_txt_conversion_normalizes_newlines(self) -> None:
        converted = convert_to_txt("one\r\ntwo\rthree", "txt")
        self.assertEqual(converted, "one\ntwo\nthree\n")


class ExtractTests(unittest.TestCase):
    def test_extracts_pointer_oid(self) -> None:
        text = (
            "version https://git-lfs.github.com/spec/v1\n"
            f"oid {OID_A}\n"
            "size 12044\n"
        )
        self.assertEqual(extract_lfs_objects(text), [SHA_A])

    def test_extracts_bare_sha256_and_hex(self) -> None:
        text = f"{OID_C}\n{SHA_D}\n"
        self.assertEqual(extract_lfs_objects(text), [SHA_C, SHA_D])

    def test_strips_sha256_prefix_and_writes_64_lowercase_hex(self) -> None:
        objects = extract_lfs_objects(f"oid {OID_A}\n{SHA_B.upper()}\n")
        self.assertEqual(objects, [SHA_A, SHA_B])
        for oid in objects:
            self.assertRegex(oid, r"^[0-9a-f]{64}$")
            self.assertNotIn("sha256:", oid)

    def test_deduplicates_and_keeps_first_seen_order(self) -> None:
        text = "\n".join(
            [
                OID_B,
                OID_A,
                "sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                SHA_B,
                OID_E,
            ]
        )
        self.assertEqual(extract_lfs_objects(text), [SHA_B, SHA_A, SHA_E])

    def test_ignores_40_character_git_shas_and_partial_hex(self) -> None:
        text = "commit 0123456789abcdef0123456789abcdef01234567\nshort deadbeef\n"
        self.assertEqual(extract_lfs_objects(text), [])

    def test_does_not_match_hex_inside_longer_tokens(self) -> None:
        text = "ff" + SHA_A + "aa"
        self.assertEqual(extract_lfs_objects(text), [])


class PipelineTests(unittest.TestCase):
    def test_csv_pipeline_writes_outputs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            result = process_file(SAMPLES / "customer_with_headers.csv", tmp)
            self.assertEqual(result.detected_format, "csv")
            self.assertEqual(result.objects, [SHA_A, SHA_B, SHA_E])
            self.assertTrue(result.converted_path.is_file())
            listing_lines = result.objects_path.read_text().splitlines()
            self.assertEqual(listing_lines, [SHA_A, SHA_B, SHA_E])
            for line in listing_lines:
                self.assertRegex(line, r"^[0-9a-f]{64}$")
            report = result.report_path.read_text()
            self.assertIn("detected_format: csv", report)
            self.assertIn("lfs_object_count: 3", report)
            self.assertIn(str(result.source_path), report)

    def test_json_pipeline_unique_objects(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            result = process_file(SAMPLES / "customer_nested.json", tmp)
            self.assertEqual(result.detected_format, "json")
            self.assertEqual(result.objects, [SHA_A, SHA_B, SHA_E])

    def test_txt_pipeline_deduplicates_pointers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            result = process_file(SAMPLES / "customer_pointers.txt", tmp)
            self.assertEqual(result.detected_format, "txt")
            self.assertEqual(result.objects, [SHA_A, SHA_B])
            listing = result.objects_path.read_text()
            self.assertEqual(listing, f"{SHA_A}\n{SHA_B}\n")

    def test_headerless_csv_and_array_json_samples(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            csv_result = process_file(SAMPLES / "customer_without_headers.csv", tmp)
            json_result = process_file(SAMPLES / "customer_array.json", tmp)
            self.assertEqual(csv_result.objects, [SHA_C, SHA_D])
            self.assertEqual(json_result.objects, [SHA_C, SHA_D])

    def test_ndjson_sample(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            result = process_file(SAMPLES / "customer_ndjson.json", tmp)
            self.assertEqual(result.detected_format, "json")
            self.assertEqual(result.objects, [SHA_A, SHA_B])


class CliTests(unittest.TestCase):
    def test_cli_prints_report_and_writes_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            completed = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "lfs_tool",
                    str(SAMPLES / "customer_oids.txt"),
                    "-o",
                    tmp,
                ],
                cwd=ROOT,
                check=False,
                capture_output=True,
                text=True,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIn("detected_format: txt", completed.stdout)
            self.assertIn("lfs_object_count: 3", completed.stdout)
            objects = Path(tmp, "customer_oids.lfs-objects.txt").read_text().splitlines()
            self.assertEqual(objects, [SHA_C, SHA_D, SHA_E])
            for line in objects:
                self.assertRegex(line, r"^[0-9a-f]{64}$")
                self.assertFalse(line.startswith("sha256:"))
            self.assertTrue(Path(tmp, "customer_oids.converted.txt").is_file())
            self.assertTrue(Path(tmp, "customer_oids.report.txt").is_file())

    def test_cli_missing_file_exits_nonzero(self) -> None:
        completed = subprocess.run(
            [sys.executable, "-m", "lfs_tool", "does-not-exist.txt"],
            cwd=ROOT,
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(completed.returncode, 0)


class JsonRoundTripSanity(unittest.TestCase):
    def test_nested_sample_is_valid_json(self) -> None:
        json.loads((SAMPLES / "customer_nested.json").read_text())


if __name__ == "__main__":
    unittest.main()
