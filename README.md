# LFS_tool

This tool was made to help identify unique LFS objects for LFS selective deletion tickets.

It accepts CSV, JSON, or TXT and writes unique 64-character SHA-256 object IDs, one per line.

NDJSON is accepted as JSON (`.json`, `.ndjson`, or `.jsonl`). Any other file type is rejected.

Live page: https://dennis-kido.github.io/LFS_tool/

CLI:

```bash
python3 -m lfs_tool <customer-file>
```

Chrome extension for deleting or restoring a list of objects on stafftools: see [extension/README.md](extension/README.md). Delete and restore process the whole pasted list in batches of up to 500 and continue automatically until every object is done. If stafftools returns Page not found for an object's lookup, the run records it as already deleted and continues with the next object. A recognised not-found search message is recorded as not found.

The homepage can also ask the extension to walk every page of a repository's stafftools large files list:

- **LFS objects in a repository** downloads a TXT file of every listed object ID, one bare 64-character lowercase SHA-256 hex per line.
- **Total LFS storage used by a repository** adds up the listed object sizes and shows the object count.

Both actions use the signed-in stafftools session through the extension. They include Available objects and any Archived objects that appear in the same list. They do not delete, restore, or purge anything. If a page fails, the walk stops and reports that page.
