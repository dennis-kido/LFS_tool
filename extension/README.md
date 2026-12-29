# LFS Object Deleter (Chrome extension)

Deletes a list of Git LFS objects one by one on
`https://admin.github.com/stafftools/repositories/<org>/<repo>/large_files`,
using the session you are already signed in with.

## Install

1. Download the ZIP from the Docs guide on the website and unzip it, or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the folder that contains `manifest.json`.
4. Sign in to stafftools in the same Chrome profile, then click the extension's toolbar icon.

## Use

The **Docs** link in the extension opens the full guide (`guide.html` on the website).


1. Enter the organisation and repository.
2. Paste or upload the `.txt` object list from LFS_tool: one bare 64-character lowercase SHA-256 ID per line (up to 5,000).
3. Start with **Dry run**, which only searches. Then try **Delete** on one or two objects before a large batch.
4. Delete mode asks you to confirm the repository and the object count.
5. Use **Pause**, **Resume** and **Stop** at any time, and **Download results (CSV)** for the per-object log.

## What it does for each ID

- Fills in the "Object ID" search box and clicks **Search**.
- **Available**: clicks the **Delete** button in that object's row, searches the ID again, and counts it as deleted only when the state is **Archived**.
- **Archived**: skips it as already deleted.
- A recognised "not found" message: records it as not found.
- Anything else stops the run.

It also stops on login redirects, pages outside the expected repository, a closed tab, and three errors in a row. Delete is never clicked twice automatically. If a run stops after Delete was clicked, **Resume** searches that ID again first.

The extension never clicks Purge, Restore, Disable, Rebuild or Default. It accepts one confirmation prompt or dialog per deletion, and refuses prompts that mention those actions, bulk deletion or another ID, or that ask for typed input.

## Settings

**Advanced settings** in the extension holds the CSS selectors, button and message text, and timing. The defaults are in `core.js`. If the real page differs, set `selectors.objectRow`, `selectors.objectState` or `selectors.deleteButton`, or add the page's wording to `text.notFound`.

## Permissions

`storage` (run progress and settings, kept locally), `scripting`, and access to `https://admin.github.com` only. The extension makes no network requests of its own, handles no credentials, and cannot be controlled by websites.

## Tests

After changing the extension, rebuild the downloadable ZIP from the repository root with `python3 build_extension_zip.py`. CI fails if the ZIP is out of date.


```bash
cd extension/tests
node --test unit.test.js
npm install && npx playwright install chromium
npm run e2e        # or: npm run e2e:full  (adds a 420-object run)
```

Browser tests load a temporary copy of the extension pointed at `tests/mock-server.js`, with faster pacing.
