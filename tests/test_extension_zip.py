import sys
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import build_extension_zip as pack  # noqa: E402


class ExtensionZipTest(unittest.TestCase):
    def test_zip_matches_extension_source(self):
        with zipfile.ZipFile(pack.TARGET) as archive:
            packed = {name: archive.read(name) for name in archive.namelist()}
        expected = pack.extension_files()
        self.assertIn(f"{pack.FOLDER}/manifest.json", expected)
        self.assertTrue(
            packed == expected,
            "lfs-object-deleter.zip is out of date. Run: python3 build_extension_zip.py",
        )

    def test_guide_offers_only_the_local_zip(self):
        guide = (pack.ROOT / "guide.html").read_text(encoding="utf-8")
        self.assertEqual(guide.count(f'href="{pack.TARGET.name}"'), 1)
        for text in ("github.com", "git clone", "LFS_tool"):
            self.assertNotIn(text, guide)
        workflow = (pack.ROOT / ".github/workflows/pages.yml").read_text(encoding="utf-8")
        self.assertIn(pack.TARGET.name, workflow)


if __name__ == "__main__":
    unittest.main()
