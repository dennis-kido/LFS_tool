# LFS Object Deleter (Chrome extension)

Deletes or restores a list of Git LFS objects one by one on
`https://admin.github.com/stafftools/repositories/<org>/<repo>/large_files`,
using the session you are already signed in with. The website can also ask
this extension to walk every page of that list and return the object IDs and
sizes.

## Install

1. Download the ZIP from the Docs guide on the website and unzip it, or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the folder that contains `manifest.json`.
4. Sign in to stafftools in the same Chrome profile, then click the extension's toolbar icon.

## Use

The **Docs** link in the extension opens the full guide (`guide.html` on the website).


1. Paste a link into **Repository link**. It accepts `https://github.com/<org>/<repo>` (including deeper paths and `.git`), clone addresses such as `git@github.com:<org>/<repo>.git`, `https://admin.github.com/stafftools/repositories/<org>/<repo>/…` and plain `<org>/<repo>`. The parsed `org/repo` is shown below the box, and anything else is rejected. The pasted link is never opened.
2. Click **Use with LFS Object Deleter** on the website to prefill the IDs, or paste or upload the `.txt` object list from LFS_tool: one bare 64-character lowercase SHA-256 ID per line. Delete and restore process the whole list (up to 50,000 IDs) in batches of up to 500 and continue automatically until every object is done. Dry-run lists longer than 500 still run in batches that you start by hand. If you stop a run, unfinished IDs are kept.
3. Start with **Dry run**, which only searches. Then try **Delete** on one or two objects before a large batch.
4. Delete mode requires all four confirmations before the run starts. That confirmation covers the whole list, including later batches that continue automatically:
   - I checked the repository and the number of objects.
   - The requester is an admin or owner of the repository.
   - The customer understands deletion is permanent, and that any commits still referencing these objects will show missing LFS files.
   - The customer understands LFS objects are stored per repository network, so forks that reference the same objects will also lose them.
5. To undo a finished delete run, click **Restore … deleted objects**. To restore any list, choose **Restore** mode.
6. Use **Pause**, **Resume** and **Stop** at any time, and **Download results (CSV)** for the per-object log.
7. On the website, **LFS objects in a repository** and **Total LFS storage used by a repository** read the same list through this extension. They follow **Next** until the list ends, include Available and Archived rows, and never click Delete, Restore or the Danger Zone actions.

## What it does for each ID

Requests run in the background from one inactive stafftools tab, which is closed when the run ends. Progress is shown on the extension's screen.

- Sends the same GET request as the "Object ID" search form.
- **Available**: submits the **Delete** form in that object's row, with its CSRF token, searches the ID again, and counts it as deleted only when the state is **Archived**.
- **Archived**: skips it as already deleted.
- A GitHub **Page not found** (HTTP 404) response for that object's search: records it as already deleted and continues with the next object. Nothing is deleted in this run.
- A recognised "not found" message: records it as not found and continues.
- Anything else stops the run. A 404 or a missing search box on the repository page, or on a response that is not that object's not-found lookup, still stops the run.

A restore run works the other way round: it submits the per-object **Restore** form only for an **Archived** object, requires **Available** afterwards, and skips objects that are already Available. If that object's search returns Page not found, it records the object as already deleted and continues. A recognised "not found" message is recorded as not found. It refuses any request that matches a bulk control on the page. A restore list longer than 500 objects is restored in batches of up to 500, continuing automatically until the list is finished.

It also stops on login redirects, security challenges, pages outside the expected repository, a closed tab, and three errors in a row. An action is never submitted twice automatically. If a run stops after one was submitted, **Resume** searches that ID again first.

The extension never uses Purge LFS objects, Restore LFS objects, Disable, Rebuild or Default, and a delete run never uses Restore. It accepts one confirmation prompt or dialog per object, and refuses prompts that mention those actions, bulk deletion or another ID, or that ask for typed input.

## Settings

**Advanced settings** in the extension holds the CSS selectors, button and message text, and timing. The defaults are in `core.js`. If the real page differs, set `selectors.objectRow`, `selectors.objectState` or `selectors.deleteButton`, or add the page's wording to `text.notFound`.

## Permissions

A content script on `https://lfs-tool.denniskariuki.com` accepts IDs when the user clicks **Use with LFS Object Deleter**, and starts a read-only list walk when the user clicks **LFS objects in a repository** or **Total LFS storage used by a repository**. The list walk cannot delete or restore objects. After an install or update the content script is also added to website tabs that are already open.

`storage` (run progress and settings, kept locally), `scripting`, access to `https://admin.github.com`, and access to the website so open tabs reconnect after an install or update. Its only requests are same-origin requests to stafftools made from that tab. It stores no credentials, and websites cannot start or control a run.

## Tests

After changing the extension, rebuild the downloadable ZIP from the repository root with `python3 build_extension_zip.py`. CI fails if the ZIP is out of date.


```bash
cd extension/tests
node --test unit.test.js
npm install && npx playwright install chromium
npm run e2e        # or: npm run e2e:full  (adds a 420-object run)
```

Browser tests load a temporary copy of the extension pointed at `tests/mock-server.js`, with faster pacing.
