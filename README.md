# LFS_tool

This tool was made to help identify unique LFS objects for LFS selective deletion tickets.

It accepts CSV, JSON, or TXT and writes unique 64-character SHA-256 object IDs, one per line.

Live page: https://dennis-kido.github.io/LFS_tool/

CLI:

```bash
python3 -m lfs_tool <customer-file>
```
