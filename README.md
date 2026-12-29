# LFS_tool

Identify Git LFS objects in customer-sent files so they can be reviewed for deletion.

Customers may send CSV, JSON, or TXT. This tool detects the format, converts the file to plain TXT, extracts unique LFS object identifiers, and writes one object per line. It does **not** delete objects or call any external API.

## Requirements

Python 3.9+ and the standard library only.

## Run

From the repository root:

```bash
python3 -m lfs_tool samples/customer_with_headers.csv
```

Or:

```bash
python3 lfs_tool.py samples/customer_nested.json -o lfs-output
```

## What it writes

By default, output goes to `./lfs-output/`. For an input named `customer.csv` the tool writes:

| File | Contents |
| --- | --- |
| `customer.converted.txt` | Normalized plain-text form of the customer file |
| `customer.lfs-objects.txt` | Unique SHA-256 object IDs, one 64-character lowercase hex ID per line, first-seen order |
| `customer.report.txt` | Detected format, source path, and object count |

The same short report is printed to stdout.

## Detection and conversion

The customer does not need to label the format.

1. **JSON** if the content is a JSON object, array, or JSON Lines (NDJSON), even when the extension is wrong.
2. **CSV** if the extension is `.csv`, or the content has a stable multi-column delimiter (comma, semicolon, tab, or pipe). Header and headerless CSV are both accepted.
3. **TXT** otherwise. Line endings are normalized to `\n`.

Conversion keeps values that may hold LFS identifiers:

- CSV: every field, including headers, in row-major order, one value per line.
- JSON: every object key and leaf value, including nested objects and arrays.
- TXT: the original text with normalized newlines.

## What counts as an LFS object

An object is a SHA-256 Git LFS OID. These forms are recognized:

- a standard pointer:

  ```
  version https://git-lfs.github.com/spec/v1
  oid sha256:<64 hex chars>
  size <bytes>
  ```

- a bare `sha256:<64 hex>` token
- a standalone 64-character hex digest

Each listed object is the SHA-256 digest only: exactly 64 lowercase hex characters, with no `sha256:` prefix. Example:

```
8e0bd09be886dbd3f03e2e0274de5a1088a7d736a15f5058b9e9fce233be901e
```

The same digest in different source forms is one object. Order is first-seen.

## Samples and tests

Sample customer files live in `samples/`.

```bash
python3 -m unittest discover -s tests -v
```

## Browser page

The same detection, conversion, and extraction also run in the browser. Uploaded files stay on the local machine; the page does not send them to a server.

The upload page is `index.html` at the repository root, with `styles.css`, `lfs-core.js`, and `app.js` beside it.

Open the static site locally from the repository root:

```bash
python3 -m http.server 8080
```

Then visit http://127.0.0.1:8080/. Choose or drop a customer file to see the detected format, object count, and object list. Download `*.lfs-objects.txt` or `*.converted.txt` for the unique SHA-256 IDs, one 64-character lowercase hex ID per line. The converted download does not include CSV headers, paths, sizes, or other source columns.

GitHub Pages publishes this repository from `main` at `/`, so the project URL is the upload page:

https://dennis-kido.github.io/LFS_tool/

Pushes to `main` rebuild that legacy Pages site. `.github/workflows/pages.yml` still tests the CLI and browser extractor. If Pages is later switched to GitHub Actions, the workflow stages the same root files so the project URL stays the upload page.

## Browser and CLI match check

```bash
python3 -m unittest discover -s tests -v
node tests/match_cli.js
```

`tests/match_cli.js` runs the Python CLI on the sample files and checks that the browser extractor reports the same format and object listing. The page's converted TXT download uses that same object listing: unique IDs only, one per line.

## Out of scope

This tool only identifies objects. It does not delete Git LFS data, rewrite history, or call deletion APIs.
