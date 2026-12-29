# LFS Object Deleter (Chrome extension)

Deletes or restores a list of Git LFS objects one by one on
`https://admin.github.com/stafftools/repositories/<org>/<repo>/large_files`,
using the session you are already signed in with. A separate **Purge all** flow, started from the website, can remove every LFS object in a repository's network.

## Install

1. Download the ZIP from the Docs guide on the website and unzip it, or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the folder that contains `manifest.json`.
4. Sign in to stafftools in the same Chrome profile, then click the extension's toolbar icon.

## Use

The **Docs** link in the extension opens the full guide (`guide.html` on the website).


1. Paste a link into **Repository link**. It accepts `https://github.com/<org>/<repo>` (including deeper paths and `.git`), clone addresses such as `git@github.com:<org>/<repo>.git`, `https://admin.github.com/stafftools/repositories/<org>/<repo>/…` and plain `<org>/<repo>`. The parsed `org/repo` is shown below the box, and anything else is rejected. The pasted link is never opened.
2. Click **Use with LFS Object Deleter** on the website to prefill the IDs, or paste or upload the `.txt` object list from LFS_tool: one bare 64-character lowercase SHA-256 ID per line. The tool handles up to 500 objects per run. Longer lists (up to 50,000 IDs) run in batches of 500; each later batch is started and confirmed by hand, and unfinished IDs are kept.
3. Start with **Dry run**, which only searches. Then try **Delete** on one or two objects before a large batch.
4. Delete mode requires all four confirmations before every run, including each later batch:
   - I checked the repository and the number of objects.
   - The requester is an admin or owner of the repository.
   - The customer understands deletion is permanent, and that any commits still referencing these objects will show missing LFS files.
   - The customer understands LFS objects are stored per repository network, so forks that reference the same objects will also lose them.
5. To undo a finished delete run, click **Restore … deleted objects**. To restore any list, choose **Restore** mode.
6. Use **Pause**, **Resume** and **Stop** at any time, and **Download results (CSV)** for the per-object log.
7. To purge everything, click **Purge all** on the website. In the extension window that opens, enter the repository link, tick the last three confirmations above and click **Purge**. There is no second confirmation.

## What it does for each ID

Requests run in the background from one inactive stafftools tab, which is closed when the run ends. Progress is shown on the extension's screen.

- Sends the same GET request as the "Object ID" search form.
- **Available**: submits the **Delete** form in that object's row, with its CSRF token, searches the ID again, and counts it as deleted only when the state is **Archived**.
- **Archived**: skips it as already deleted.
- A recognised "not found" message: records it as not found.
- Anything else stops the run.

A restore run works the other way round: it submits the per-object **Restore** form only for an **Archived** object, requires **Available** afterwards, and skips objects that are already Available. It refuses any request that matches a bulk control on the page.

It also stops on login redirects, security challenges, pages outside the expected repository, a closed tab, and three errors in a row. An action is never submitted twice automatically. If a run stops after one was submitted, **Resume** searches that ID again first.

Dry run, Delete and Restore never use Purge LFS objects. No mode uses Restore LFS objects, Disable, Rebuild or Default, and a delete run never uses Restore. It accepts one confirmation prompt or dialog per object, and refuses prompts that mention those actions, bulk deletion or another ID, or that ask for typed input.

## Purge all

Only a confirmed purge can use the Danger Zone **Purge LFS objects** control. It has its own command and page actions, and per-object modes also refuse any request identical to the purge request.

- The website can only ask, on a real click, for the purge window (`purge.html`) to open. It passes no input and cannot read or control that window. Only that window can start a purge, once. The result is shown there and on the extension's main screen.

- It requires exactly one such control in the Danger Zone, opening a dialog titled "Purge LFS objects" that asks "Are you sure you want to remove all LFS objects from this repository's network?" and offers **Cancel** and **Delete LFS objects**.
- The form must post, with a CSRF token, to a recognisable bulk LFS removal path under the same repository that no other control uses. Anything missing or ambiguous is refused and nothing is sent. These rules are fixed in `core.js` and `page.js`.
- The attempt is recorded before sending. The extension submits at most once, never retries, and offers no pause or resume.
- The result shows the HTTP status, the page reached and any message stafftools returned. It is marked as accepted only when a new message says so; otherwise the outcome is reported as an error or unknown.

## Settings

**Advanced settings** in the extension holds the CSS selectors, button and message text, and timing. The defaults are in `core.js`. If the real page differs, set `selectors.objectRow`, `selectors.objectState` or `selectors.deleteButton`, or add the page's wording to `text.notFound`.

## Permissions

A content script on `https://lfs-tool.denniskariuki.com` accepts IDs when the user clicks **Use with LFS Object Deleter**. It can only prefill the form or ask for the purge window to open. After an install or update it is also added to website tabs that are already open.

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
