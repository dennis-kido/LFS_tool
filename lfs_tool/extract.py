"""Extract unique Git LFS object identifiers."""

from __future__ import annotations

import re

# Git LFS OIDs are SHA-256 digests. After CSV/JSON conversion they may appear as:
#   - a pointer line: oid sha256:<64 hex>
#   - a bare sha256:<64 hex> token
#   - a standalone 64-character hex digest
OID_RE = re.compile(
    r"(?:sha256:)?(?<![0-9A-Fa-f])([0-9A-Fa-f]{64})(?![0-9A-Fa-f])",
    re.IGNORECASE,
)


def extract_lfs_objects(text: str) -> list[str]:
    """Return unique SHA-256 object IDs in first-seen order.

    Each object is written as exactly 64 lowercase hex characters. Any
    ``sha256:`` prefix is stripped. The same digest found as a pointer, a
    ``sha256:`` token, or a bare hex string is one object.
    """
    seen: set[str] = set()
    objects: list[str] = []
    for match in OID_RE.finditer(text):
        oid = match.group(1).lower()
        if oid in seen:
            continue
        seen.add(oid)
        objects.append(oid)
    return objects


def objects_to_txt(objects: list[str]) -> str:
    if not objects:
        return ""
    return "\n".join(objects) + "\n"
