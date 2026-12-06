# Download management (experimental)

Status: experimental. Inactive unless the optional `downloads` permission is granted and
enabled from `downloads.html`, which is not linked from the existing interface.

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
downloads.html / downloads.js        experimental manager page (extension page)
        │  HCL_DL messages (own pages only)
download-background.js               queue service: plan, enqueue, commands, history
        │                     │
download-core.js              download-humble.js
(provider-neutral)            (Humble adapter)
 planner, queue engine,        inventory, detail parsing, admission,
 path rules, history           action discovery, link signing, tab bridge
        │                     │  HCL_DL_PROVIDER messages to a Humble tab
chrome.downloads              content.js → HumbleDownloads.installBridge()
```

### Metadata and admission

- The adapter reads a purchase's detail page in the Humble tab and checks the principal, the
  component, `productEntitlementId` and the parent `userId` against the saved account scope.
- Each item resolves to one of: `verified`, `not-accessible`, `missing-at-provider`,
  `no-direct-download`, `unresolved`, `not-in-library`. Only `verified` items produce files.
  Identity is by provider identifiers. Title similarity never authorizes a download.
- Records are saved per account in sharded storage (`dlm:humble`). They hold file facts and a
  `providerRef` (`purchaseId`, `itemId`, relative link, `downloadKey`, platform, scope), never a
  signed link. Redemption keys are not read. Only a count is kept.

### Planning (deterministic)

- The input is normalized files: `fileKey`, purchase and item titles, content type, format, label,
  size and checksums. `fileKey = humble:<itemId>:<hash(platform|key|link)>`.
- Policy: format order per content type (books epub > pdf; comics cbz > cbr > pdf > epub;
  audiobooks mp3 > m4b > m4a > flac > ogg > wav), mode, supplements, layout, and re-download.
- When an item has several distinct files in the chosen format, all of them are kept. Items with
  no preferred format keep every format. Identical content (same md5 and size) is kept once.
- Paths: `Humble Library/<Category>/<Purchase>/<file>`. Names are sanitized: reserved device names,
  shortcut extensions, control and format characters, separators, and leading or trailing dots.
  Text is NFC-normalized. Limits: segment 80, file 120, path 200. A name clash moves the file into
  a title folder. A remaining clash gets a ` [hash6]` suffix.
- Every entry gets a status: `new`, `completed-before`, `changed-since-download` or
  `already-queued`. Pages send purchase IDs, a policy and chosen `fileKey`s. The background re-plans
  from saved, account-checked metadata. Paths and file facts are never taken from a page.

### Queue and native downloads

- States: `queued`, `signing`, `starting`, `downloading`, `paused`, `retry-wait`, `completed`,
  `failed`, `cancelled`, `needs-signin`, `unresolved`. Transitions are checked against an explicit
  table.
- Storage: queue `dlq:<provider>:<n>` (32 shards), history `dlh:<provider>:<n>`, control
  `dlqMeta:<provider>` (`seq`, `paused`, `blocked`, `cooldownUntil`). Operations are serialized.
  Link signing runs outside the lock and is fenced by an attempt token.
- At most 2 concurrent transfers. Each pump runs on a 1-minute alarm and on events.
- The `starting` state is saved before `downloads.download()` is called. The signed link is passed
  straight to the browser and never stored.
- `conflictAction: 'uniquify'` and `saveAs: false`. An existing file is never overwritten. A
  browser rename is recorded (`renamedByBrowser`). Chrome on Windows may also replace an extension
  the system doesn't know: Humble's EPUBs, served as `application/zip`, are saved as `.zip`.
- A browser download belongs to a queue item only if:
  - `byExtensionId` names this extension;
  - it is in the planned folder;
  - its name has the planned stem, allowing a ` (n)` suffix and a changed extension.

  A download that disappears or stops matching is retried under the transient policy: counted and
  backed off, never restarted at once.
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

- `signing` returns to `queued`.
- `starting` without a download ID searches this extension's downloads by start time and planned
  name, using the same ownership rule:
  - exactly one match is adopted;
  - no match is re-queued;
  - several matches fail as `ambiguous-start`.
- Running transfers are compared with the browser's state, so a missed event cannot leave an item
  waiting.

### Humble adapter boundary

The background never contacts Humble. It asks a registered Humble tab (`HCL_DL_PROVIDER`) for
`metadata` or `sign`:

- Tab IDs are kept in `storage.session`, at most 5, with failover.
- The tab registers only after downloads are enabled, and only from the top frame of
  `https://www.humblebundle.com`.
- Requests are spaced at least 1 s apart. The background waits up to 180 s for a tab's reply, which
  covers a cold action discovery.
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
| Path and name sanitization | download-core.js | Yes, unchanged | Root folder is a parameter. |
| Normalized file model, format choice, planner | download-core.js | Yes | Format tables are policy data. A store with other media adds rows. |
| Queue engine, states, retries, recovery, history | download-core.js | Yes, unchanged | Storage keys are prefixed by provider name. |
| Sharded storage map | download-core.js | Yes | |
| Installed-browser test driver and fake downloads | tests/download-fixture.mjs, tests/downloads-runtime*.{mjs,js} | Mostly | Synthetic provider path is generic. The `--humble` mode is Humble-specific. |
| Manager page | downloads.html/js | Partly | Layout and queue views are generic. Wording and purchase list are Humble-specific. |
| Inventory, detail parsing, admission, action discovery, signing, tab bridge | download-humble.js | No | Provider-specific by design. |
| Background wiring | download-background.js | Pattern only | About 120 lines to copy per extension. |

For a second extension such as Fanatical Library, the plan is to copy `download-core.js` as a
versioned file and write a new adapter that does four things:

1. derive purchases from that extension's own synchronized data;
2. read file metadata with that store's session;
3. map files into the normalized model with stable `fileKey`s;
4. implement `acquire`.

Fanatical's delivery model (direct links, keys only, or another download API) has not been
investigated. The adapter interface may need an extra field once a second real provider exists, so
it is not generalized further now.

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
| Saved extension | Replaced by content type when the system doesn't know it (`.epub` → `.zip`), seen live on Windows | Not observed live |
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
- Account isolation: every metadata record, queue item and history record carries `accountId`.
  Plans and history show only the active account. Signing re-checks account and scope, and a
  change holds the queue as `needs-signin`.
- Release seams `TEST_ORIGINS = []` and `TEST_PROVIDER = false` are changed only in development test
  packages, and each test asserts that its replacement applied exactly once.
- No telemetry, external services, native helper or full-library download. Every download is
  chosen from a plan that the user confirms (above 25 files or 5 GB).


Residual risks:

- Completion is reported by the browser, without checksum verification.
- A user with shell access to the profile can read queue metadata (titles and relative provider
  links, no signed links).
- Provider markup changes break metadata reading until the parser is updated. Such failures are
  reported as `incompatible` and never guessed.
