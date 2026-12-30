"""Parse representative stafftools large-files HTML without a live session."""

from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CORE = ROOT / "extension" / "core.js"
FIXTURES = ROOT / "extension" / "tests" / "fixtures"


class InventoryParseTest(unittest.TestCase):
    def parse(self, name: str, page_url: str, require_size: bool = True) -> dict:
        script = f"""
        const C = require({json.dumps(str(CORE))});
        const fs = require('fs');
        const html = fs.readFileSync({json.dumps(str(FIXTURES / name))}, 'utf8');
        const result = C.parseInventoryHtml(html, {json.dumps(page_url)}, 'example-org', 'example-repo', {{ requireSize: {str(require_size).lower()} }});
        process.stdout.write(JSON.stringify(result));
        """
        out = subprocess.check_output(["node", "-e", script], text=True)
        return json.loads(out)

    def test_ids_sizes_and_next_link(self):
        base = "https://admin.github.com/stafftools/repositories/example-org/example-repo/large_files"
        first = self.parse("large-files-page1.html", base)
        self.assertTrue(first["ok"], first.get("error"))
        self.assertEqual(
            [item["id"] for item in first["objects"]],
            [
                "0232a958b14e66906abe8fefe5451e7ef5cbef43c3316df5b43daadeeff3be6b",
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
            ],
        )
        self.assertEqual(first["objects"][0]["sizeBytes"], round(98.5 * 1024))
        self.assertEqual(first["objects"][1]["state"], "Archived")
        self.assertTrue(first["objects"][2]["sizeExact"])
        self.assertEqual(first["objects"][2]["sizeBytes"], 2048)
        self.assertEqual(
            first["nextUrl"],
            base + "?prev=&start=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        )
        self.assertNotIn(
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            [item["id"] for item in first["objects"]],
        )

        second = self.parse("large-files-page2.html", first["nextUrl"])
        self.assertTrue(second["ok"], second.get("error"))
        self.assertIsNone(second["nextUrl"])
        self.assertEqual(second["objects"][0]["sizeBytes"], round(4.52 * 1024))

    def test_displayed_units(self):
        script = """
        const C = require(%s);
        const sizes = ['512 Bytes', '98.5 KB', '2 MB', '1.5 GB'].map((s) => C.parseSizeText(s));
        process.stdout.write(JSON.stringify(sizes));
        """ % json.dumps(str(CORE))
        sizes = json.loads(subprocess.check_output(["node", "-e", script], text=True))
        self.assertEqual(sizes[0], {"bytes": 512, "exact": True, "label": "512 bytes"})
        self.assertEqual(sizes[1]["bytes"], round(98.5 * 1024))
        self.assertEqual(sizes[2]["bytes"], 2 * 1024 * 1024)
        self.assertEqual(sizes[3]["bytes"], round(1.5 * 1024 ** 3))


if __name__ == "__main__":
    unittest.main()
