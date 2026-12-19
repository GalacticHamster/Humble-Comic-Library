# Download management

Open **Download Manager** from the extension popup, the library page, or the Humble Library
sync panel. The **Titles** and **Bundles & Orders** views can also open the manager with a
verified native title or purchase selected. Historical orders provide context. Only the
active account's verified Humble Library entitlements can authorize downloads.

Choose **Enable Download Manager** to opt in. The beta is off on fresh installations and on
upgrade from 1.1.3. Upgrades retain an existing choice. Turning it off stops new scheduling,
removes the optional download permission and keeps the manager's records. The browser may
continue transfers it already started. Regranting permission leaves held work for review.

1. In **Select content**, search or filter by content type and file availability. Select the
   current page, all filtered titles, the entire eligible library, or individual purchases,
   titles and files. Expanding a title shows files Humble has already listed. Preparing a plan
   checks missing file information for the selection. The manager reuses an open Humble
   Library tab for these checks and for new download links. Keep it signed in. If you just
   reloaded the extension, reload that Humble tab and use **Check Humble connection**. A reloaded
   extension can leave an older tab unreachable; if the check still fails, the manager offers
   **Open Humble Library in a new tab**, which always connects.
2. In **Preferences**, choose an independent format rule for books, comics and audiobooks.
   Individual file choices can override a title's default selection. Choose
   a folder layout, root, date style, filename style and optional supplements. The path
   preview uses your selected purchase when files are available. Otherwise it shows an
   example. The root is relative to the browser's download directory, which the browser
   controls. Purchase layouts keep the bundle together, including PDF and CBZ editions of comics.
   The purchase category uses all available title and file information. A purchase with distinct
   media types uses **Mixed media** in the standard purchase layouts. The reference-compatible
   preset keeps its category conventions. With standard categories, choose **Content type / Files**
   for separate media folders, or choose **Bundle / Files** for purchase folders without a category. Saved assignments keep
   their category and folder name for the same organization policy.
3. Choose **Prepare download plan** to see the exact files, intended destinations, known
   bytes, unknown sizes, duplicates to skip and items needing a check. Review the updated
   plan if file information or account selection changes. Plans with more than 25 files or
   more than 5 GiB of known size require an additional confirmation.
   A selection that is already queued links to **Activity**. A selection already downloaded
   links to **History**. Reviewing the same selection again creates no duplicate queue entries.
4. **Start selected downloads** requests the browser's optional permission on first use.
   Browsing saved inventory and preferences remains available without permission. Allowing
   permission does not by itself queue files. Removing permission holds groups with unfinished
   work; if the permission is already missing when the background starts, the same hold applies.
   Native transfers may continue in the browser while the extension cannot monitor them.
   If existing work is globally paused, starting a reviewed plan runs that plan alone.
   The plan shows any sign-in, account, permission, or safety hold that needs attention.

**Activity** acknowledges a started plan at once and says what is happening while links are
gathered: reading the purchase, locating Humble's download method, or requesting the link.
The search may take about a minute because requests are paced to roughly one per second.
The manager remembers a method that worked and checks again when Humble rejects it as stale.
Activity also shows the next retry time, ready files, individually paused files, held groups and files
that need attention. A group separates completed files, files the browser saved that still need
review, and transfers that failed or are blocked. **View files needing attention** opens the
transfer list for that group. **Pause all** stops scheduling and pauses active transfers. Use
**Resume previously authorized work** to resume that scheduling. To continue a held group,
review and release it individually. A temporary interruption can show an automatic retry.
If Humble's file information cannot be read, the affected group offers a connection check.
If the connection works but Humble declines the signing action, the group offers a link retry.
Use the browser's Downloads UI to review an
uncertain transfer before confirming it or authorizing another copy. The manager can be
closed while the background and browser continue already authorized work.

For a saved-size discrepancy, inspect the file before choosing **Confirm this is the
intended file** in **Activity**. **History** then shows **Confirmed by you** and retains
the size discrepancy. An ordinary plan skips that completed file. Confirmation does not
verify the file against Humble's checksum or change a folder check in **Backup**.

**History** shows previously completed download records for the active account. Search by
purchase, title or filename, or filter by media, format, completion date, confirmation
source and filename differences. The browser may change a suggested filename, including
its extension. The manager shows both names, and can ask the browser about file presence
or open its folder when the download can still be correlated. The browser's answer is its last
known state, not a check on disk; when the browser no longer lists a matching download (its list
was cleared, or the file was moved), opening the folder is unavailable and the record is kept.
Completion, presence and size comparison are separate signals. A download alone is not checked against Humble's
checksums; the **Backup** view can check files in a folder you choose. Any file rename is left
to you.

**Backup** checks a backup you already have and keeps your backup up to date:

1. Choose a backup location: the browser's download folder, or a named folder such as an
   external drive. Choose the folder to check: the whole backup, the Humble Library folder, one
   category or one purchase folder. Only that folder is read, on this computer, and nothing in
   it is changed, moved, renamed or deleted.
2. Choose how thoroughly to check. **Quick** finds files and compares sizes. **Confirm
   uncertain matches** reads only files whose identity is uncertain. **Full** compares every
   file with Humble's published checksums and can take hours for a large backup. When you check a
   folder kept in Chrome again, unchanged files reuse an earlier checksum result after a few of
   them are read again; a newly chosen folder, and every folder in Firefox, is checked afresh.
   A full check that ignores earlier checks never reuses.
3. Review the results before saving them: files found, confirmed by checksum, missing,
   different, or uncertain. Choose the right file where several could match. Incomplete
   downloads such as `.part` files never count.
   For a differing file you inspected and want to retain, choose **Keep this inspected copy**
   and then **Save these results**. The manager reads that copy’s checksum and keeps the mismatch
   visible. The decision is tied to the checked location, local contents, and Humble’s listed
   version. A Quick check that does not reread the checksum shows the earlier decision as unchecked.
   A Full check rereads it and stops applying the choice when the file or Humble’s listing changes.
4. The summary shows how much of your library the checked location holds. **Review backup
   plan** then downloads only what you choose: new files, files missing from the checked
   folder, files Humble changed since your copy (saved beside the old one), or files that did
   not finish before. Downloads go to the browser's download directory, which may differ from
   the folder you checked.

If a purchase was previously split across category folders, select their common parent in
**Backup** to check both. The manager recognizes earlier paths and leaves the files in place.
To consolidate manually, preview the new purchase folder first. Copy the files into it without
overwriting any existing copies. Run a Full check on the destination and resolve any conflicting
names or mismatches before removing old copies. History retains the original download paths.

**Export download history** saves your downloads and checks as a file, without download links,
sign-in details or browser paths. **Import download history** on another browser or computer
records it as history from elsewhere. It never proves the files are on that computer: check a
folder to confirm them. Only history of the same Humble account can be imported.
The export records that you chose to keep a differing copy. It carries no authority to accept
another copy. Select an accepted file individually in the backup plan to download a new copy.

**Where downloads are saved.** Browsers let an extension save files only inside the browser's own
download directory, the folder set in the browser's settings. The manager saves everything in a
**Humble Library** folder there and cannot choose another drive or folder; it never reads or changes
the browser's setting, and checking a backup folder does not change where downloads go. Choosing
any destination folder in the manager is a possible later improvement.

To keep the library on another drive on Windows without moving the browser's other downloads,
replace the **Humble Library** folder with an NTFS directory junction to a folder on that drive. The
browser still saves to `Downloads\Humble Library\…`; Windows stores the files on the other drive.
Only that folder is redirected: the browser's download location and every other download are
unchanged, and recorded paths, history and backup checks stay valid.

1. Let running downloads finish, then close the Download Manager.
2. Create the target folder, for example `D:\Humble Library`. If `Downloads\Humble Library`
   already exists, move everything in it to the target, keeping its folders, and delete the then
   empty folder.
3. In **Command Prompt** (`mklink` is a Command Prompt command, not a PowerShell one), run, with
   your own download directory if it is not `Downloads`:

   ```
   mklink /J "%USERPROFILE%\Downloads\Humble Library" "D:\Humble Library"
   ```

4. Open the Download Manager and continue. Free space is that of the target drive.

The target must be a folder on a local drive; a junction cannot point to a network share. To undo,
remove the junction with `rmdir "%USERPROFILE%\Downloads\Humble Library"` (without `/s`): that
removes the link and keeps the files on the target drive. Do not delete the junction folder's
contents, which are the files on the target drive. A symbolic link may work the same way on macOS
and Linux; that has not been tested.

Download records and saved ownership are separate. Switching or clearing the library does
not clear completion history. The engine rechecks the active account and current entitlement
before requesting each new link. Signed links are used only to start native transfers and are
excluded from the extension's persistent records, history files and compatibility report.

The feature downloads DRM-free files from purchases already present in the synchronized Humble
Library through the browser's own download manager. The validated chain is:

saved inventory → verified entitlement → provider file metadata → planned file → signed link
requested just before the download → native browser download → recorded result.

## 1. Provider feasibility (Humble)

| Need | Humble source | Notes |
|---|---|---|
| Purchases and items | Existing Library synchronization (`libraryEntitlements`) | Already account-scoped (`principalId`, `userId`). |
| File metadata | `GET /home/library/<productEntitlementId>`. A Next.js Flight payload whose `ProductKeysDownloads` component carries `userLibraryItem.entitlements.downloads[]` | Per item: `id`, `type: download_drm_free`, title, then `downloads[]` with `platform` and `downloadStruct[]` (`name`, `url.web` relative link, `fileSize`, `md5`, `sha1`). |
| Signed link | Server action `getSignedUrlsForEntitlements`: `POST` to the detail URL with header `Next-Action: <id>` and body `[["<contentEntitlementId>"]]` | Reply: `{ok, data:{signedUrls:{<subproduct>:{<downloadKey>:{<encoded relative link>: url}}}}}`. `ok:false` with `not_authenticated` means signed out. |
| Action identifier | Discovered at run time from the page's script chunks (`createServerReference)("<hex>", …, "getSignedUrlsForEntitlements")`) | Chunks are read as text and matched with a regular expression. Nothing is executed. Identifiers are never hardcoded. A changed identifier is rediscovered once, otherwise reported as an incompatible page. Live, the Flight payload names no chunks, so the scripts come from the purchase page's own `<script src>` list: same origin, `/_next/static/chunks/` only, at most 40, about 1 per second. A cold discovery takes about a minute. |
| Authentication | The signed-in Humble tab | Requests run in the content script on the same origin. The extension has no host permissions and no cookie access. |

Feasibility: **feasible**, confirmed live. Signed links come from `cdn.humble.com` with one query
parameter, and the `signedUrls` keys are the encoded relative links. A reply lists every file of the
item, and exactly one entry is accepted. Main risk: the Next.js action and component shapes are
undocumented and may change.

## 2. Architecture

```
downloads.html / downloads.js        Download Manager (extension page)
        │  HCL_DL messages (own pages only)
download-background.js               wiring: database, migration, engine, discovery, policies, folders
        │                                  │
provider-neutral                          download-humble.js (Humble adapter)
 download-store.js      record store       inventory, detail parsing, admission,
 download-migrate.js    migration          action discovery, link signing, tab bridge
 download-paths.js      organization             │  HCL_DL_PROVIDER messages to a Humble tab
 download-core.js       planning, queue     content.js → HumbleDownloads.installBridge()
 download-discovery.js  metadata discovery
        │
chrome.downloads, IndexedDB (hcl-downloads-humble)
```

The engine, record store, migration, path planner and discovery scheduler are provider-neutral.
The Humble adapter resolves inventory, verifies account scope and acquires links from the
provider tab. Each extension owns its queue and concurrency limit.

### Record storage

The background owns one IndexedDB database per provider. The Humble database is
`hcl-downloads-humble`, schema version 2. Version 2 added the backup stores; a version 1
database upgrades in place with its records kept.

| Store | Primary key | Purpose |
|---|---|---|
| `files` | `[accountId, fileKey]` | File facts, provider references and purchase lookup |
| `purchases` | `[accountId, purchaseId]` | Discovery state, item resolutions and freshness |
| `queue` | `id` | Account, state, session, file and unique browser download ID indexes |
| `attempts` | `id` | Transfer intent and recovery evidence |
| `history` | `[accountId, fileKey]` | Completed transfers |
| `sessions` | `id` | Confirmed plans and holds |
| `policies` | `[accountId, name]` | Saved format and organization settings |
| `folders` | `[accountId, policyKey, purchaseId]` | Stable assignments with unique normalized folder keys within a policy |
| `control` | `key` | Recovery controls, migration state, remembered signing action and this installation's history source ID |
| `locations` | `id` | Backup locations: the browser download folder and labelled folders (a label and the selected folder's own name, never an absolute path) |
| `verifications` | `[accountId, locationId, fileKey]` | What a check of one location found for one file: state, how it matched, relative path, size and checksum results, method, provider version, time |
| `imports` | `[accountId, fileKey, sourceId]` | History imported from another installation, per source, apart from this browser's own history |
| `checks` | `id` | Completed checks of a location: scope, level, completeness and counts |

Related writes share one transaction. Transactions await only their own requests.
The memory backend implements the same ordered index, uniqueness and atomicity contract.
Purchase, queue and history lookups use bounded or indexed reads; the UI's active account
determines which plans and records can be used.

### Metadata and admission

- The adapter reads a purchase's detail page in the Humble tab and checks the principal, the
  component, `productEntitlementId` and the parent `userId` against the saved account scope.
- Each item resolves to one of: `verified`, `not-accessible`, `missing-at-provider`,
  `no-direct-download`, `unresolved`, `not-in-library`. Only `verified` items produce files.
  Identity is by provider identifiers. Title similarity never authorizes a download.
- Records are saved per account in the download database:
  - one `files` record per file;
  - one `purchases` record per purchase, holding item resolutions, freshness (`observedAt`) and
    completeness (`status`).

  File records hold file facts and a `providerRef` (`purchaseId`, `itemId`, relative link,
  `downloadKey`, platform, scope), never a signed link. Redemption keys are not read; only a
  count is kept.
- An incomplete later reply never removes files verified before: an unresolved item keeps its
  earlier files, marked `staleSince`.
- Discovery is bounded to 25 purchases per batch with 1.5 seconds between purchases, in addition
  to the tab's request pacing. One-shot alarms resume pending work and retries. Discovery supports new, stale
  (older than 30 days), retry, all, and selected purchases. Account or provider-wide failures
  pause the job. A per-purchase failure is retried after 1, 5 and 30 minutes. Cancelling restores
  pending purchases to their prior states. Discovery saves metadata without queuing files or
  changing ownership or synchronization records.
- Item outcomes that a later read would not change (`no-direct-download` for keys-only or
  external-only items, and `not-accessible`) leave a purchase `complete`. Retry mode reads only
  failed purchases and partial purchases with an outcome that could change. Stale refreshes read
  everything. Records saved before this distinction are normalized at startup from their saved
  items, with no provider request.
- A file the provider lists with size 0 is an anomaly of its listing. It is excluded from plans
  (`provider-empty-file`), mentioned in the plan review, and never counted as missing.

### Planning (deterministic)

- The input is normalized files: `fileKey`, purchase and item titles, content type, format, label,
  size and checksums. `fileKey = humble:<itemId>:<hash(platform|key|link)>`.
- Policy: independent format rules per supported content type, supplements, duplicate bundles,
  and new copies. The default format orders are:

  | Content type | Order |
  |---|---|
  | Book | EPUB > PDF |
  | Comic | CBZ > CBR > PDF > EPUB |
  | Audiobook | MP3 > M4B > M4A > FLAC > OGG > WAV > ZIP |
- Preferences choose among each type's edition formats only. Other formats (source code, extras,
  unknown) are companions and are kept.
- When an item has several distinct files in a chosen format, all of them are kept. Highest
  preferred falls back to all available editions when none match. All selected skips editions
  outside its list. All available keeps every edition. The existing handling of media without
  format rules and the distinction between supplemental and companion files are preserved.
- Matching files inside one title can be combined when format, checksum and size agree. Across
  purchases the default skips only identically named bundles with complete matching inventories
  of items, formats, sizes and provider checksums. Incomplete listings, different tiers and changed
  files remain separate. Matching files in unrelated bundles keep independent destinations.
  Of identical purchases, the plan keeps the one whose files are already present: recorded
  downloads, or copies verified in the checked folder, where content confirmed by checksum but
  shared by the purchases' common folder counts for the purchase that recorded downloading it.
  Its updates and repairs are planned there, and the other purchases are skipped as copies. Only
  when no purchase has present files does the order of purchase identifiers decide.
- Paths are relative to the browser's download folder. The organization policy offers
  `type-bundle`, `bundle`, `year-type-bundle`, `type-bundle-title` and `type` layouts.
  It supports a configurable root, compact, underscore, hyphen and readable bundle styles,
  and provider or compact file stems. The `hb-default`, `compact-dated` and
  `reference-compatible` presets set the usual combinations.
- The flat **Content type / Files** layout gives each file a stable purchase-specific filename
  suffix. It is the same whether planned alone or together with other purchases. Existing download
  records retain their saved paths. Path fitting preserves extensions and disambiguating suffixes.
- Dates come from the same historical/native reconciliation as Titles and Bundles & Orders
  (`HumbleLibraryBrowser.reconcile`), in this order:
  - **Historical order:** an imported historical order's own transaction date, when that order is
    confidently associated with the native purchase. That means the same name with most titles
    shared, or a similar name with every title of the smaller record shared, and a unique best pairing.
  - **Order History:** Humble's Order History date, matched by name.
  - **Campaign date:** only when neither applies, the start of the bundle's sale from the campaign
    index packaged with the extension (`campaign-index.js`, see `docs/campaign-index.md`). The
    purchase's Library name must belong to exactly one indexed campaign; a name with several
    campaigns stays undated. This is an approximation for folder names only: it is never shown or
    used as the purchase date, and it never makes a file new or missing. No network request is
    involved.

  Repeat purchases of one bundle with identical contents are paired in a fixed order. Their order
  dates, like campaign dates, name folders but are never used as the purchase's own date (`folderDate` against
  `purchasedAt`). An ambiguous or conflicting association gives no date. The literal calendar date
  is used without a timezone conversion. Supported prefixes are `YYMMDD`, `YYYYMMDD` and
  `YYYY-MM-DD`. With no date the prefix is omitted (zero-filling remains an explicit option), and a
  year folder is `Undated`. First-seen, release and download times never substitute for a purchase
  date.
- The Python `hb_sync.py`-compatible preset uses a `YYMMDD` prefix (none when no date is known),
  folds the title with NFKD to ASCII, strips apostrophes and the recognized Humble bundle
  prefixes, and joins capitalized words up to 64 characters. It uses `Audio Books` for
  bundles with at least half audiobooks and `Books/Comics` or `Books/Books` for comics and books.
  The provider filename is retained within the filename limit. Stable collision suffixes
  distinguish purchases with equal titles and dates. Readable text is retained when the
  folded title is empty.
- A purchase keeps the folder first assigned to it under a policy, even when a better date becomes
  known later. The year folder of the `year-type-bundle` layout is recorded with a new assignment;
  an assignment recorded before that keeps the year of the purchase's order dates (or `Undated`),
  so a campaign date added later never moves files already assigned. A new folder that would match another purchase's gets a stable identity-derived
  suffix. A backup check can keep the names of purchase folders it recognized for future downloads
  (see Backup maintenance).
- Names are sanitized:
  - reserved device names;
  - shortcut extensions;
  - control and format characters;
  - separators;
  - leading or trailing dots.

  Text is NFC-normalized. Limits are 100 characters per segment, 150 per filename and 200 per
  path. If needed, the planner shortens the common purchase path once, then shortens individual
  title folders or filenames. Extensions and collision suffixes are preserved.
- Name clashes are resolved over all of a purchase's files: a clash moves the file into a title
  folder, and a remaining clash gets a ` [hash6]` suffix.
- Changing the naming policy leaves files already on disk alone. History is keyed by account
  and file, so a new organized copy requires the explicit new-copy option.
- Every entry gets a status: `new`, `completed-before`, `changed-since-download` or
  `already-queued`. Pages send purchase IDs, a policy and chosen `fileKey`s. The background re-plans
  from saved, account-checked metadata. Paths and file facts are never taken from a page.

### Queue and native downloads

- States: `queued`, `signing`, `starting`, `downloading`, `paused`, `retry-wait`, `review`,
  `completed`, `failed`, `cancelled`, `needs-signin`, `unresolved`. Transitions are checked against
  an explicit table. `review` holds an entry whose outcome cannot be established.
- Storage: IndexedDB stores `queue`, `attempts`, `history`, `sessions` and `control`, one record per
  entry, attempt or completed file. Related updates share one transaction. Link signing runs
  outside transactions and is fenced by a claim token.
- Each confirmed plan is a session. Held sessions (from migration or an account change) start
  nothing until released. *Resume all* and new plans never release them.
- At most 2 concurrent transfers. Events wake the pump directly. A one-shot alarm covers active
  transfer reconciliation, ready work and scheduled retries. Idle or disabled workers clear it.
- An attempt record with a one-way URL digest is saved before `downloads.download()` is called. The
  signed link is passed straight to the browser and never stored.
- Per-file limits survive restarts: 4 link requests, 3 transfer initiations, 5 resumes. A circuit
  breaker stops new initiations after repeated replacement or lost transfers, or when a session
  exceeds its plan's allowance.
- `conflictAction: 'uniquify'` and `saveAs: false`. An existing file is never overwritten.
- The intended and browser-assigned names are recorded separately (`nameDiffers`). Chrome takes the
  extension from the server's own file name (`Content-Disposition` or URL), so Humble EPUBs may be
  saved as `.zip`. A name difference never causes another transfer.
- A browser download belongs to a queue entry only if:
  - `byExtensionId` names this extension;
  - its URL digest matches the attempt's.

  Records from the older download store have no digest, and fall back to the planned folder and stem. A
  download ID belongs to at most one entry.
- A transfer that disappears, or whose ID names another download, is looked up again by digest.
  Otherwise it is held for review, never restarted automatically.
- Interruptions are classified as:
  - user: cancelled;
  - disk: failed, and the queue is held with `disk-full`;
  - fatal: failed;
  - expired link (`SERVER_FORBIDDEN`, `SERVER_UNAUTHORIZED` and similar): the partial file is
    discarded and a new link is requested;
  - otherwise: resumed if `canResume`.
- Provider failures:
  - `signin` / `account`: `needs-signin`, queue held;
  - `provider-unavailable` / `incompatible`: re-queued, queue held;
  - `rate-limited`: cooldown;
  - `transient`: backoff of 5 s, 30 s, 2 min and 10 min, up to 4 attempts;
  - anything else: `unresolved`.
- History records hold `evidence: 'browser-reported-complete'`, a size check against the expected
  size, and `checksumVerified: false`. Extensions cannot read file contents, so checksums are not
  verified.

### Recovery

At startup, when the permission is granted, and on every pump, the engine reconciles with
`downloads.search`:

- `signing` returns to `queued`, and the link request stays counted.
- `starting` without a saved download ID searches this extension's downloads started since the
  attempt:
  - exactly one URL-digest match is adopted;
  - several matches, or only name-based candidates, are held for review (`ambiguous-start`);
  - nothing at all is re-queued, with the initiation still counted.
- Running transfers are compared with the browser's state, so a missed event cannot leave an item
  waiting.
- Migration copies only the older `dlq:`, `dlh:`, `dlm:` and `dlqMeta:` download keys in
  `storage.local`. Deterministic record identities let an interrupted migration repeat without
  overwriting already copied or updated records. Source keys are removed only after every
  copied record is verified. New work remains disabled until migration succeeds. Pending work
  is held for review, and already tracked browser transfers retain their identity.

### Humble adapter boundary

The background never contacts Humble. It asks a registered Humble tab (`HCL_DL_PROVIDER`) for
`metadata` or `sign`:

- Tab IDs are kept in `storage.session`, at most 5, with failover.
- The tab registers only after downloads are enabled, and only from the top frame of
  `https://www.humblebundle.com`.
- Requests are spaced at least 1 s apart. The background waits up to 180 s for a tab's reply, which
  covers a cold action discovery.
- The adapter shares an in-flight action discovery per tab. It validates the last remembered
  build identifier by using it, and rediscovers once when the identifier is no longer accepted.
- `sign` re-checks the account and scope, and re-reads detail data older than 2 minutes.
- A signed link is accepted only if:
  - exactly one `ok` result names the file;
  - it is the matching `downloadKey`;
  - it is HTTPS on the default port, without embedded credentials;
  - the host is a subdomain of `humble.com` or `humblebundle.com`.

## 3. Reusability and the provider adapter boundary

The engine receives a provider object, a downloads API, a storage area, a scheduler and an account
reader:

```
provider.id
provider.acquire(item) → { ok: true, url } | { ok: false, code, retryAfterMs? }
provider.allowUrl(url) → whether a returned link may be handed to the browser
codes: signin | account | provider-unavailable | incompatible | rate-limited | transient | <other>
```

| Component | File | Reusable by another provider | Notes |
|---|---|---|---|
| Path and name sanitization | download-paths.js | Yes, unchanged | Root folder is a parameter. |
| Normalized file model, format choice, planner | download-core.js | Yes | Format tables are policy data. A store with other media adds rows. |
| Queue engine, states, retries, recovery, history | download-core.js | Yes, unchanged | Account-scoped records live in a provider database. |
| Record store | download-store.js | Yes | IndexedDB and memory expose the same contract. |
| Installed-browser test driver and fake downloads | tests/download-fixture.mjs, tests/downloads-runtime*.{mjs,js} | Mostly | Synthetic provider path is generic. The `--humble` mode is Humble-specific. |
| Manager page | downloads.html/js | Partly | Layout and queue views are generic. Wording and purchase list are Humble-specific. |
| Inventory, detail parsing, admission, action discovery, signing, tab bridge | download-humble.js | No | Provider-specific by design. |
| Background wiring | download-background.js | Pattern only | About 120 lines to copy per extension. |

An additional provider requires an adapter that can do four things:

1. derive purchases from that extension's own synchronized data;
2. read file metadata with that store's session;
3. map files into the normalized model with stable `fileKey`s;
4. implement `acquire`.

There is no shared runtime, repository or cross-extension coordination. Each extension keeps its
own queue, history and permission and stays independently installable. Two extensions downloading
at once each apply their own concurrency limit.

## 4. Browser capability comparison

| Capability | Chrome (MV3 service worker) | Firefox (MV3 event page) |
|---|---|---|
| Optional `downloads` permission at run time | Yes | Yes |
| `download()` with subfolders, `uniquify`, `saveAs:false` | Yes | Yes |
| Pause, resume, cancel, `canResume` | Yes | Yes |
| Paused download state | `in_progress` with `paused:true` | `interrupted`, error `USER_CANCELED`, `paused:true`. The engine reads `paused` first. |
| Background wake on download event | Yes, after the worker stops (tested with `ServiceWorker.stopAllWorkers`) | Yes; also tested after extension reload |
| Permission removed and granted again | Same namespace | Namespace object replaced and listeners dropped. Listeners are attached once per namespace object, and pumps sweep running transfers. |
| Headless test grant | Needs a test package that moves `downloads` into required permissions | `extensions.webextOptionalPermissionPrompts=false`; the page button is clicked |
| File contents of downloads | Not readable | Not readable |
| File existence | `exists` field, cached: still `true` 5 s after the file was deleted or moved; no refresh API | Same |
| Download history after a full browser restart | Kept, IDs unchanged | Not listed in the measured configuration |
| Directory picker (`showDirectoryPicker`) in extension pages | Yes, with a user gesture; handles can be kept in IndexedDB | No |
| Folder input (`webkitdirectory`) in extension pages | Yes: relative paths, sizes, times, streaming | Yes |
| Hashing in a worker from an extension page | Yes | Yes |
| Web Crypto MD5 / SHA-1 | No / one-shot only | No / one-shot only |
| Saved extension when the server names another one (`Content-Disposition`, final URL) | The server's extension replaces the requested one, even with an `onDeterminingFilename` suggestion; content type alone does not rename | The requested name is kept |
| Duplicate name from `uniquify` | `name (1).ext` | `name(1).ext` |
| Live provider validation | Ebook, comic and audiobook samples, including an EPUB saved with a ZIP filename | Comic PDF transfers, duplicate-copy handling, and read-only EPUB, audio and DRM-free software metadata samples |


## 5. Backup maintenance

Modules, all provider-neutral except the Humble wiring in `download-background.js`:

| Module | Role |
|---|---|
| `download-backup.js` | Local file index, matching, scope, checksum results, reuse rules, summaries |
| `download-backup-access.js` | Read-only folder adapters (folder input; directory handle) and a hashing worker pool |
| `download-verify-worker.js` | Streams one file in 4 MiB slices through MD5 or SHA-1 |
| `download-hash.js` | Incremental MD5 (RFC 1321) and SHA-1 (FIPS 180-4) |
| `download-history.js` | Portable history export, validation, account association and merge planning |
| `downloads-backup.js` | The Backup view |

### Folder access

| | Chrome | Firefox |
|---|---|---|
| Folder input (`webkitdirectory`) | Supported; a new selection after each reload | Supported; a new selection after each reload |
| Directory picker | Supported; the handle is kept in this browser and may need a renewed permission | Unsupported |
| Recursive listing | Folder input or handle | Folder input |
| Streaming checksums | Worker | Worker |
| Picker from the background | No | No |
| Origin-private file system | Not used: it cannot reach an existing backup | Not used |

Chrome uses the picker when available and falls back to the folder input. Both adapters give
paths relative to the selected folder, with the folder's own name first; browsers do not expose
an absolute path and none is stored. Directory handles stay in a page-owned database and are
never exported. Neither adapter writes, renames, moves or deletes. Folders named `_sync_state`,
`.git`, `$RECYCLE.BIN` and similar are skipped without being read.

A check belongs to a folder selection, apart from the location it is saved under. A Chrome folder
kept for the location and opened again, or a newly chosen folder that Chrome reports is the same
entry (`isSameEntry`), continues the selection; any other folder, and every folder input (both
browsers), starts a new one. Browsers cannot show that a folder is on the same physical drive:
another drive mounted at the same place passes the comparison, which is why earlier checksums are
reused only after a fresh sample (see Checksums).

### Backup locations

A location is the browser download folder or a labelled folder. Verification results are kept
per account and location, so a check of one location never counts for another. Each result also
records the folder selection it came from and whether that selection continued the one checked
before. A location name is organization, not evidence: two folders checked under one name are
two selections. Removing a location removes its results, never files.

### Evidence

| Evidence | Where | Meaning |
|---|---|---|
| Browser-reported completion | `history` | This browser finished an extension download |
| Browser-reported presence | asked on demand | The browser's cached estimate; not inspection |
| Imported completion | `imports` | Another installation reported it; never presence here |
| Located | `verifications` | Found in a checked folder, with how it matched |
| Size matched | `verifications.size` | Equal to the provider size; not integrity |
| Checksum verified | `verifications.checksum` | The provider's MD5 or SHA-1 matches, calculated by the latest check or reused within the same selection; algorithm and provider checksum recorded |
| Earlier checksum | `verifications.earlier` | An earlier check matched; the latest check did not repeat it |
| Mismatch | `verifications` | Found, but the size or checksum differs |
| Missing | `verifications` | Absent from the latest saved check within its confirmed coverage |
| Unknown | no current result | Outside the latest confirmed coverage, or not checked |
| Provider changed | computed | Current provider facts differ from the recorded version |

Each record carries its time, its folder selection and whether a checksum was calculated or reused.
Results describe the folder when it was checked; size and modification time cannot show that
contents are unchanged. Summaries count checksums calculated, reused and earlier-only separately.
An earlier finding of absence stays in storage, but a later check with narrower coverage
can leave that file unknown. A repair plan uses only the latest check to establish absence.

### Matching

Lookups are by file name and name stem; nothing compares every local file with every provider
file. For one provider file and one local file, in decreasing strength:

1. **Expected path**: the local path ends with the file's expected purchase folder and name under
   the saved organization, any preset (including the reference-compatible one, also with the
   historical order's bundle name when it differs), or a path this browser recorded; and the size
   agrees or is unknown. A name the browser recorded counts the same. With several copies there (a
   repair saved beside a damaged copy under a browser-numbered name), a full check reads up to five
   and a copy matching the published checksum decides.

   Folders compare without a leading date (`YYMMDD_`, `YYYYMMDD_`, `YYYY-MM-DD_`, the
   older tool's `000000_`, or none), so a missing or different date does not hide a purchase's
   folder. Sometimes several purchases expect the same folder apart from its date (repeat
   purchases). Then a local file belongs to one of them only if its folder also matches that
   purchase's date. Otherwise it is ambiguous, never located or missing.
2. **Changed extension in the expected folder**, same size: possibly renamed by a browser. It
   counts only after a checksum match.
3. **Name and size elsewhere**, unique among provider files and local files: probable. It counts
   only after a checksum match or a person's choice.
4. **Checksum only** (full check only): a local file whose name matches no provider file, of
   exactly the size of a provider file that has no other candidate. It is read, and it identifies
   that file only if its published checksum matches; a different checksum leaves the earlier
   result. Each local file is read at most once, however many provider files share its size; its
   digest decides among them. Provider files of one size with the same published checksum are
   identical content, so a match there stays shared (see below).

A name alone, a size alone or a similar title never identifies a file. A file of another format
with the same stem is another file. A name and size shared by several provider files is
ambiguous; the review lists the candidates, and a person can choose one. Identical published
contents at another purchase's path are reported as equivalent contents, not as this purchase's
copy. `.part`, `.crdownload` and similar files never count; an empty file is a mismatch.

A matching checksum proves the content. It makes a local file a purchase's own copy only when no
other provider file claims that local file. Identical content belonging to several purchases
(repeat or overlapping bundles) stays ambiguous, marked as confirmed content
(`content-confirmed-shared`), so one copy is never assigned to a particular purchase.

When a provider file is not found but the folder holds a file of the same name at another size
(`older-version`: usually a version the provider has since replaced) or the same name in another
format (`other-format`: possibly one the provider no longer offers), the result's reason says so.
Its state does not change, and such a file is never read for checksums.

The selected folder's place in the library is inferred from aligned paths. At least 90% must agree,
and the place must be shown by at least a tenth of the files expected there (up to three), so one
stray file never places a folder at the root of the library.

A recognized place is not the folder's intended coverage. Before saving, the review asks **What
should this folder contain?**:
- *some of my library* (the default; nothing is missing);
- *complete copies of the purchases found here*;
- *everything of selected types in the recognized place*;
- *everything expected in the recognized place*;
- optionally *every format*, not only the preferred ones.

A file is missing only when all of these hold:
- the listing completed;
- its expected path lies in the recognized place;
- the confirmed coverage includes it.

Everything else not found stays unknown, and selecting one category or purchase folder never makes
other files missing. The background saves a missing result only with confirmed coverage. The check
record keeps the chosen coverage, and in plans an earlier missing result without it is not evidence
of absence.

The review can also keep the names of purchase folders it recognized for future downloads of those
purchases. A purchase qualifies when every file of it found at its expected place lies in one local
folder that no other purchase uses. The names are kept under the layout they matched, and that
layout can optionally become the saved organization. Existing assignments are never replaced, a
name in use is not given to another purchase, and nothing on disk is renamed or moved.

### Checksums

Levels: quick (sizes only), uncertain matches only, full, and full ignoring earlier results.
Files are hashed in a worker pool (two workers) in 4 MiB slices with progress and cancellation.
A cancelled, short or failed read, or a file whose size or modification time changed, never
receives a checksum result. Browsers offer no atomic snapshot of a folder: a file replaced while it
is read with the same size and time is not detected. A worker that fails is stopped and its file
counts as unreadable.

An earlier match is reused only within the same continuing folder selection, for the same path,
size, exact modification time and provider checksum, and only after a fresh read of a random sample
of those files (about one in ten, one to four files) still matches; any difference means nothing
is reused. Reuse is labelled as such. A result is saved only against the provider checksum it was
compared with, while that is still the provider's checksum. Completed checksums of an interrupted
check are kept in the page's database so a check of the same selection continues; a new selection
starts afresh.

MD5 and SHA-1 are used only to compare local files with the provider's published checksums.

### Incremental plans

Each preferred file is in one category:

| Category | Meaning | Selected by |
|---|---|---|
| `satisfied` | Found by a folder check, or recorded here when no location is used. Size evidence and checksum verification are reported separately | — |
| `accepted-copy` | A copy you chose to keep despite a mismatch. The decision belongs to this file, provider version, path, location and inspected local checksum | Individually, for an additional copy |
| `satisfied-imported` | Recorded in imported history, when the person trusts it | — |
| `missing` | Downloaded before (here or elsewhere) and absent from the checked folder within its confirmed coverage | Repair |
| `differs` | Present in the checked folder, but its size or checksum differs from Humble's listing (an older copy, or a listing that is out of date) | Replace |
| `changed` | Humble's contents differ from the recorded version | Updates |
| `needs-verification` | Recorded as downloaded (here, or in imported history that is not trusted), but not confirmed in the location | — |
| `uncertain` | Ambiguous or unconfirmed match, including a previously kept copy whose checksum the current check did not read | — |
| `new-purchase` | Purchased after the last backup activity (verified purchase date) | New |
| `newly-listed` | First listed after the last backup activity | New |
| `not-recorded` | No completion recorded; no date makes it new | New |
| `failed-before` | The last transfer failed or needs review | Retry |
| `queued` | Already queued | — |

The last backup activity is the newest recorded completion or the location's last check. A
missing date never becomes "new". A changed file is downloaded as a new copy beside the old one;
a repair is a new copy of the missing file, and a replacement a new copy beside a differing one.
Categories without a group are never selected by default. A checksum match attributed to a
different purchase does not satisfy this file's backup requirement. A separate bundle-level
exclusion can use a complete matching purchase, with recorded completion for an ordinary plan
or checksum-confirmed files in the checked location for a backup plan. The exclusion never
records the skipped bundle as downloaded or verified. A full check also reads a copy at its expected place whose size differs: if
its checksum matches Humble's, Humble's listed size is out of date and the copy is verified
(`provider-size-outdated`). Incremental options and each file's latest recorded
completion are part of the plan's review stamp: a plan reviewed for one selection cannot start
another, and a reviewed new copy cannot run again once that copy has finished.

Several Download Manager pages may be open at once; the background decides every action. A plan
reviewed in one page is refused after another page changes preferences, evidence or the account;
simultaneous starts of one file start one transfer.

Provider changes: the same kind of checksum differing, or a different size, is a content change.
A checksum newly published for the same size, a new file name with the same contents, a new
signed link or a purchase title change are not.

### Portable history

Format `library-download-history`, version 1: provider, export time, generator, a random source
ID per installation, a SHA-256 digest of the provider account scope (no account identifiers),
organization, location labels, and per file its identity, titles, format, expected name, size,
checksums, intended path, browser-assigned name, completion evidence and verifications. Never
exported: signed links, cookies, credentials, keys, browser download IDs, attempt IDs, directory
handles, absolute paths, provider references or raw provider responses.

Import validation: at most 32 MiB and 200,000 records; the format, version (newer versions are
refused), provider, account digest and source are checked; each record is rebuilt field by field
(unknown fields are dropped); unsafe paths and names, invalid sizes, checksums, evidence and
states reject that record. Duplicates are merged; differing duplicates are reported as conflicts.

Merge: imports are stored per source in one transaction, apart from local history. Re-importing
the same file changes nothing; an older export from the same source never replaces a newer one.
A record whose checksum or size differs from Humble's current file is kept as a conflict and never
used. A record for a file not in the verified file information has no effect until it is.

Account association: the digest is derived from the provider's own account identifiers, so every
installation of an account (another browser, a reinstall) has the same digest and its history is
imported. A history with another digest is refused: customers of the same bundle receive identical
files, so matching files never show that two accounts belong to one person; the overlap is only
reported. Only same-account imports count in plans and summaries. Imported history never authorizes
a download, starts or releases work, resets limits, or adopts a browser download.

### Reference backup tool compatibility

The reference tool writes `<destination>/Audio Books|Books/Comics|Books/Books/<YYMMDD_Slug>/<file>`
and keeps `<destination>/_sync_state/` with `download_log.jsonl` (time, Order History purchase key,
title, absolute path, status) and `verified_files.json` (absolute path, size and MD5, for files
whose provider size was out of date). These carry no provider file identity and use absolute
paths, so they are not imported; the folder itself is recognized. The selected folder may have any
name, and the `reference-compatible` layout is among the expected paths.

### Destination

Downloads go to the browser's download directory; checking a folder does not change that. After a
check, up to 200 found paths are compared with this browser's recent completed extension
downloads. If one ends with a found path, the folder contains browser downloads; otherwise the
relation is not established and the view warns that repairs may land elsewhere. The browser
setting is never read or changed.

### Performance (synthetic, installed browsers)

| | Chrome 158 | Firefox 161 |
|---|---|---|
| MD5 of a 256 MiB file in a worker | 182 MiB/s | 68 MiB/s |
| Cancelling a running checksum | 17 ms | 109 ms |
| Page timer lag while hashing (16 ms timer) | max 18 ms | max 18 ms |
| 50,000 files: expected paths / match ~49,000 entries / save results | 10.3 s / 1.0 s / 20.9 s | 12.1 s / 0.5 s / 17.6 s |
| 50,000 files: backup summary / incremental plan (25,000 preferred files) | 2.4 s / 3.0 s | 1.5 s / 3.3 s |
| History export / import of 50,000 records | 1.9 s / 32.6 s | 2.6 s / 40.8 s |
| Manager reload / account switch with 50,000 files | 0.6 s / 4.0 s | 0.04 s / 2.2 s |
| Listing a 20,000-file folder (folder input) | 5.7 s browser + 2.9 s | not measured (dialog not automatable) |

Evidence reads for more than 200 files use one scan per store instead of one lookup per file.
Exact figures vary by device and disk; projected time for a full checksum of a large backup is the
backup size divided by the measured throughput and the disk's read speed, whichever is lower.

### Limits

- Browser-reported presence is a cached estimate. Clearing the browser's download list removes
  its correlation (presence unknown, Show in folder unavailable) and nothing else: completion
  records, verification results, limits and held work are unchanged, and nothing starts.
- Firefox lists no download history after a full restart in the measured configuration.
- Firefox has no directory picker; each check needs a new folder selection.
- Firefox keeps the size and modification time a file had when the folder was chosen, but reads
  its current bytes. Reads stop at the chosen size: an append is not seen, a shorter file gives a
  short read (reported as changed while being read), and a same-size change made after the folder
  was chosen is read as it is now and recorded with the chosen size and time. No browser interface
  reports that change. Firefox never reuses earlier checksums (it keeps no folder handle), and a
  later check sees the new size or time. Chrome refuses to read a file that changed after it was
  chosen and reports it as changed.
- A kept Chrome handle may need a renewed permission after a restart.
- Symbolic links and junctions: in the measured Chrome and Firefox listings, a junction inside
  the selected folder pointing outside it was not followed. Browsers do not report whether an
  entry is a link.
- Checksums depend on the provider publishing them; files without a checksum can only match by
  size.

## 6. Security and privacy

- No cookie access, host permissions, passwords or tokens. Provider requests use the signed-in
  tab's same-origin session.
- Signed links exist only in memory between `sign` and `downloads.download()`. They are never
  written to the queue, history, exports, diagnostics or logs. Error text is passed through
  `redact()`, which replaces links and local file paths.
- Status and history replies exclude links, `providerRef` and browser file paths.
- Redemption keys are never read or stored. Only their count is used, to flag keys-only items.
- Provider JavaScript is fetched as text without credentials, at most 40 same-origin chunks, and
  only pattern-matched. No remote code is executed and the extension CSP is unchanged.
- Messages:
  - manager requests are accepted only from the extension's own pages;
  - Humble registration is accepted only from the top frame of `https://www.humblebundle.com`;
  - the content-script bridge accepts only the extension itself and no tab sender.
- Account isolation: account-scoped records use the account in their key or indexed lookup,
  so provider identifiers are never assumed unique across accounts. Plans and history show only the active
  account. A download detail page can identify the account through its signed-in principal or its
  purchase owner. When the page exposes neither, the manager can remember an explicit account
  confirmation for the current saved account and its native Library binding. Confirmation does
  not override a conflicting identity, signed-out response, or missing purchase entitlement.
  Signing still requests the exact item and file from Humble and respects Humble's access decision.
  The manager can clear the saved confirmation. An account change holds the other account's sessions
  until they are released.
- Attempts keep a one-way digest of the signed URL (`fnv64:…`) to recognize the transfer, never the
  URL. The compatibility report's link scan covers `storage.local`, `storage.session` and every
  download database store.
- Release seams `TEST_ORIGINS = []` and `TEST_PROVIDER = false` are changed only in development test
  packages, and each test asserts that its replacement applied exactly once.
- No telemetry, external services, native helper or full-library download. Every download is
  chosen from a plan that the user confirms (above 25 files or 5 GB).

Residual risks:

- A download's completion is reported by the browser. Checksums are compared only when a
  person checks a folder.
  If the browser reports a saved size different from Humble's listed size, the transfer
  requires review. No new completion is recorded and no automatic retry starts.
  Earlier confirmed history and the saved file are kept. Confirm the file only
  after checking that it is what you intended to download.
- Exactly-once transfer is not possible with browser download APIs. Each selected file is
  transferred at most three times per decision.
- A user with shell access to the profile can read download metadata (titles and relative provider
  links, no signed links).
- On Windows, Chrome can save a file with the server's extension even when the plan requests
  another one. The extension cannot rename the saved file through the browser download API.
  History displays the intended and browser-assigned names. Completed files are excluded
  from ordinary plans by their provider file identity even when the filename changes.
  Choosing an additional copy uses the browser's unique-name behavior.
- Firefox can report a request after it starts. Budget enforcement overshot by one request
  in an earlier classification run. Live validation requires limits before the HTTP signing
  and native download calls in addition to the browser observer. Keep the observer active
  long enough to drain delayed attribution after a stop.
- Provider markup changes break metadata reading until the parser is updated. Such failures are
  reported as `incompatible` and never guessed.

## Dedicated Chrome validation controller

Launch the dedicated Chrome profile once through
[`serveChrome`](../tests/live-guard/chrome-controller.mjs), with the approved unpacked
validation add-on, download destination and named case functions supplied by the launch
script. Each case supplies its own scope, limits, single-use signing and transfer
authorizations, and reconciliation checks. The controller uses a local debugging pipe.
It handles consecutive cases in the same browser process.

Write each command atomically as `in-<id>.json` in the configured command directory.
Use a new ID for every command. Responses appear as `out-<id>.json`.

| Command | Behavior |
| --- | --- |
| `status` | Shows the browser and add-on identities, authorization state and activity counts. |
| `arm` with `case` | Selects a registered case for up to 60 seconds. It makes no provider requests. |
| `run` with `case` | Consumes the selection and starts the case. The terminal response appears as `out-<id>-result.json`. |
| `disarm` | Cancels the current case through its guard and clears temporary permissions. |
| `restart-worker` | Restarts the extension worker in the existing browser while idle. |
| `reload-extension` with `digest` | Reloads a verified unpacked tree at the existing path while idle. The add-on identity must stay the same. |

Keep the controller running after a case. Confirm that it reports disarmed with no
active transfers before leaving the validation browser open. The installed controller
test uses a separate disposable profile.

## Exercising normal download workflows

An existing backup folder is optional. Enable the Download Manager beta, then
select purchases or titles with the checkboxes beside their names. Expanding a
selected title shows its preferred files already checked. Change those checkboxes
to override the choice. **Select all visible** selects the entries on screen,
**Select all matching filters** includes other pages of results, and **Select
entire library** includes entries outside the filters. The Library's Titles and
Bundles & Orders views can open the manager with the corresponding selection.

**Prepare download plan** retrieves missing file information for the selected
purchases through the usual paced, cancellable checks. To retry unsuccessful
checks or refresh earlier information, use **Advanced file checks**. Preparing a
plan never starts a transfer. Review the file counts, estimated sizes and
destinations by purchase. Expand a purchase to inspect or change individual files.
The browser asks for download permission when you first select **Start selected
downloads**. Ordinary plans skip completed files. For an additional copy, select
**Allow new copies of completed files** and review the plan again. In Preferences,
set the format rule for each media type and move formats up or down to change priority.
Select **Include identical bundle purchases in this plan** for separate copies in one plan,
or change the preference for future plans. The summary shows the skipped purchases and
estimated space saved. Expand it to see the skipped and retained copies, available dates,
matching file counts and checksum evidence. Matching entries that Humble lists without files
can coexist with a complete downloadable inventory.

The Backup tab offers three workflows. **Create a new backup** prepares a library
download plan. **Update an existing backup** guides you through checking a folder,
reviewing and saving the results, and preparing a plan. **Verify an existing
backup** checks a folder without opening a download plan. Quick checks compare
names and sizes. Choose Full to check file contents against Humble's available
checksums. Files outside confirmed folder coverage remain unknown. The folder you
check can differ from the destination set in your browser.

**Clear Download Manager data** is available under **Preferences → Download Manager settings
and diagnostics**. Finish or cancel active transfers first. Clearing applies to all saved
accounts in this browser and disables the manager beta. It leaves downloaded files, browser
history, exported files and saved Humble purchases in place.
