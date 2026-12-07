# Download management

Open **Download Manager** from the extension popup, the library page, or the Humble Library
sync panel. The **Titles** and **Bundles & Orders** views can also open the manager with a
verified native title or purchase selected. Historical orders provide context. Only the
active account's verified Humble Library entitlements can authorize downloads.

1. In **Select content**, search or filter by content type and file availability. Select the
   current page, all filtered titles, the entire eligible library, or individual purchases,
   titles and files. Expanding a title shows files Humble has already listed. Use **Check file
   availability** for selected or new purchases if file information is missing. Keep a
   signed-in Humble Library tab open for these checks and for new download links.
2. In **Preferences**, put your preferred book, comic and audiobook formats first, or select
   all formats. Individual file choices can override a title's default selection. Choose
   a folder layout, root, date style, filename style and optional supplements. The path
   preview uses your selected purchase when files are available. Otherwise it shows an
   example. The root is relative to the browser's download directory, which the browser
   controls. Saved purchase folders retain their names for the same organization policy.
3. Choose **Review download plan** to see the exact files, intended destinations, known
   bytes, unknown sizes, duplicates to skip and items needing a check. Review the updated
   plan if file information or account selection changes. Plans with more than 25 files or
   more than 5 GiB of known size require an additional confirmation.
4. **Allow downloads** grants the browser's optional permission and enables transfers.
   Browsing saved inventory and preferences remains available without permission. Allowing
   permission does not by itself queue files. Removing permission holds pending work.
   Native transfers may continue in the browser while the extension cannot monitor them.

**Activity** shows groups and individual transfers, with progress and approximate speed
or time remaining where the browser reports enough information. Pause all applies to
active transfers and stops new ones. Resume all keeps held groups held. To continue held
work, review and release the specific group. Use the browser's Downloads UI to review an
uncertain transfer before confirming it or authorizing another copy. The manager can be
closed while the background and browser continue already authorized work.

**History** shows previously completed download records for the active account. Search by
purchase, title or filename, or filter by media, format, completion date, confirmation
source and filename differences. The browser may change a suggested filename, including
its extension. The manager shows both names, and can ask the browser about file presence
or open its folder when the download can still be correlated. Completion, presence and
size comparison are separate signals. The extension does not read the file to verify its
contents or checksums, and leaves any file rename to you.

Download records and saved ownership are separate. Switching or clearing the library does
not clear completion history. The engine rechecks the active account and current entitlement
before requesting each new link. Whole download-history backup, restore and filesystem
reconciliation are outside this interface. Signed links are used only to start native
transfers and are excluded from the extension's persistent records and compatibility report.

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
`hcl-downloads-humble`, schema version 1.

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
| `control` | `key` | Recovery controls, migration state and remembered signing action |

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
  to the tab's request pacing. One-minute alarms resume work. Discovery supports new, stale
  (older than 30 days), retry, all, and selected purchases. Account or provider-wide failures
  pause the job. A per-purchase failure is retried after 1, 5 and 30 minutes. Cancelling restores
  pending purchases to their prior states. Discovery saves metadata without queuing files or
  changing ownership or synchronization records.

### Planning (deterministic)

- The input is normalized files: `fileKey`, purchase and item titles, content type, format, label,
  size and checksums. `fileKey = humble:<itemId>:<hash(platform|key|link)>`.
- Policy: format order per content type, mode, supplements, and new copy. The format orders are:

  | Content type | Order |
  |---|---|
  | Book | EPUB > PDF |
  | Comic | CBZ > CBR > PDF > EPUB |
  | Audiobook | MP3 > M4B > M4A > FLAC > OGG > WAV > ZIP |
- Preferences choose among each type's edition formats only. Other formats (source code, extras,
  unknown) are companions and are kept.
- When an item has several distinct files in the chosen format, all of them are kept. Items with
  no preferred format keep every format. Identical content (same md5 and size) is kept once.
- Paths are relative to the browser's download folder. The organization policy offers
  `type-bundle`, `bundle`, `year-type-bundle`, `type-bundle-title` and `type` layouts.
  It supports a configurable root, compact, underscore, hyphen and readable bundle styles,
  and provider or compact file stems. The `hb-default`, `compact-dated` and
  `reference-compatible` presets set the usual combinations.
- Dates come from the saved, unambiguously associated Order History transaction date.
  The literal calendar date is used without a timezone conversion. Supported prefixes are
  `YYMMDD`, `YYYYMMDD` and `YYYY-MM-DD`. With no date, the prefix can be omitted or
  zero-filled, and a year folder is `Undated`. First-seen, release and download times
  do not substitute for the transaction date.
- The Python `hb_sync.py`-compatible preset uses a `YYMMDD` prefix (or `000000`),
  folds the title with NFKD to ASCII, strips apostrophes and the recognized Humble bundle
  prefixes, and joins capitalized words up to 64 characters. It uses `Audio Books` for
  bundles with at least half audiobooks and `Books/Comics` or `Books/Books` for comics and books.
  The provider filename is retained within the filename limit. Stable collision suffixes
  distinguish purchases with equal titles and dates. Readable text is retained when the
  folded title is empty.
- A purchase keeps the folder first assigned to it under a policy. A new folder that would match
  another purchase's gets a stable identity-derived suffix.
- Names are sanitized:
  - reserved device names;
  - shortcut extensions;
  - control and format characters;
  - separators;
  - leading or trailing dots.

  Text is NFC-normalized. Limits: segment 100, file 150, path 200; long paths shorten folders,
  never the file name.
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
- At most 2 concurrent transfers. Each pump runs on a 1-minute alarm and on events.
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
  - it is HTTPS on the default port;
  - the host is `humble.com`, `humblebundle.com` or a subdomain.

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
| File contents or checksums | Not readable | Not readable |
| File existence | `exists` field (best effort) | `exists` field (best effort) |
| Saved extension when the server names another one (`Content-Disposition`, final URL) | The server's extension replaces the requested one, even with an `onDeterminingFilename` suggestion; content type alone does not rename | The requested name is kept |
| Duplicate name from `uniquify` | `name (1).ext` | `name(1).ext` |
| Live provider validation | Ebook, comic and audiobook samples | Not done |


## 5. Security and privacy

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
  account. Signing re-checks account and scope, and a change holds the queue as `needs-signin`.
  An account change holds the other account's sessions until they are released.
- Attempts keep a one-way digest of the signed URL (`fnv64:…`) to recognize the transfer, never the
  URL. The compatibility report's link scan covers `storage.local`, `storage.session` and every
  download database store.
- Release seams `TEST_ORIGINS = []` and `TEST_PROVIDER = false` are changed only in development test
  packages, and each test asserts that its replacement applied exactly once.
- No telemetry, external services, native helper or full-library download. Every download is
  chosen from a plan that the user confirms (above 25 files or 5 GB).

Residual risks:

- Completion is reported by the browser, without checksum verification.
- Exactly-once transfer is not possible with browser download APIs. Each selected file is
  transferred at most three times per decision.
- A user with shell access to the profile can read download metadata (titles and relative provider
  links, no signed links).
- On Windows, Chrome can save a file with the server's extension even when the plan requests
  another one. The extension cannot rename the saved file through the browser download API.
  Firefox retained the requested extension in the synthetic probe. Live Firefox provider
  transfers remain unverified.
- Provider markup changes break metadata reading until the parser is updated. Such failures are
  reported as `incompatible` and never guessed.
