"""Rebuild lfs-object-deleter.zip, the extension download served by the site.

Run this after changing any file in extension/:  python3 build_extension_zip.py
"""

import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "extension"
TARGET = ROOT / "lfs-object-deleter.zip"
FOLDER = "lfs-object-deleter"


def extension_files():
    """Runtime files only: tests and developer notes stay out of the download."""
    return {
        f"{FOLDER}/{path.name}": path.read_bytes()
        for path in sorted(SOURCE.iterdir())
        if path.is_file() and path.suffix in {".json", ".js", ".html", ".css"}
    }


def build():
    with zipfile.ZipFile(TARGET, "w") as archive:
        for name, data in extension_files().items():
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, data)


if __name__ == "__main__":
    build()
    print(f"Wrote {TARGET.name}")
