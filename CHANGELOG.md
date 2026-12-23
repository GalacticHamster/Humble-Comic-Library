# Changelog

## 1.3.0

Available now:

- **Backup privacy:** Exported library backups no longer contain Humble account identifiers from Library entitlement checks. They are replaced by codes that only this browser can recognise. Restoring on the same browser keeps everything as before. On another browser, entitlements stay available for matching, and the next Library check re-links them to the signed-in account automatically. Purchases, reminders, download history and saved accounts are unchanged.
- **Saved accounts are never combined:** If a backup restored in this browser belongs to a different Humble account than the one now saved under the same name, the two are kept apart: the restored entitlements stay available, and the next Library check asks you to select the correct saved account instead of silently joining them. A Library check that is refused no longer changes the saved account. Restores from another browser, and checks without account information, work as before.
- **Storefront badges no longer cover Steam ratings (issue #3):** On Humble game bundle pages, the New/Owned/Possible/Partial badge was pinned to the upper-left corner of the artwork, where Humble shows its Steam review rating and labels such as DLC. The badge now moves to the upper-right corner when the upper-left corner has a native label, or just below the labels when both corners are used. Artwork without native labels keeps the badge in its usual place. Colors, tooltips and matching are unchanged.
- **Invalid Library check data:** If saved Library entitlement data cannot be verified, only that data is skipped. Bundle pages and reminders keep using your other purchases.
- **Upgrade:** Saved purchases, Library checks, reminders, review decisions, Download Manager records and Galactic Library pairing are kept. Permissions and extension IDs are unchanged. Works with Galactic Library 1.2.0, the current release.

Requires Galactic Library 1.3.0, which is not yet released:

- **Galactic Library matching:** One bundle item that Galactic Library cannot check no longer affects the other items on the page. With earlier Galactic Library versions, matching works as before.
- **Purchase sharing:** A manual import running while automatic sharing starts no longer stops sharing with Needs attention; sharing waits and finishes afterwards. Humble Library 1.3.0 already treats such an import as temporary, but Galactic Library coordinates sharing, so earlier versions can still stop and ask for attention.

These improvements start working when Galactic Library is updated. Humble Library does not need another update for them.

## 1.2.2

Key reminders:

- **Check recent purchases** rechecks up to 20 earlier purchases whose keys Humble last listed as not redeemed, oldest first, even when no purchase is new. Keys revealed since the last full sync no longer remain as reminders. Each recheck is one Library page request per purchase, skipped for purchases checked in the last two hours.
- Reminders saved by purchase imports before Humble's 2026 redesign are no longer refreshed by Humble. When the Library sync has newer evidence for the same key, it is shown instead: a key Humble now lists as revealed is no longer listed, and Galactic Library receives the newer status and check date. Other reminders of the same purchase, such as a separate trial offer, are unaffected. Activation on another store stays unknown.
- A key recheck waits while a sync runs in another Humble tab, so it never interrupts that sync.

Galactic Library companion:

- Reminders Galactic Library shares for Manning, Nintendo, PlayStation and Xbox purchases are accepted, and those providers are named in ownership explanations.
- Updated the shared matching policy to `2026-12-19.1` (`NORMALIZER_VERSION` 2, matching Galactic Library 1.2.0): trademark, service-mark, registered and copyright symbols are removed before Unicode normalization (`DOOM™` matches `Doom`); surname particles (`Le`, `van`, `de`, `di`, `al`, `bin` and similar) stay part of the surname when comparing author names; and dotted game initialisms followed by a colon, comma, dash or bracket match their undotted form (`S.T.A.L.K.E.R.: Shadow of Chernobyl` matches `STALKER: Shadow of Chernobyl`).
- Synchronized shared purchase synchronization helper `purchase-sync.js` from Galactic Library 1.2.0 (adds optional `serialize` argument for callers; existing Humble Library behavior is unchanged).
- `MATCH_ITEMS` v1 requests are unchanged: Humble Library does not send Steam AppIDs or undocumented contradiction metadata. Contradiction and AppID storefront checks await a future `MATCH_ITEMS` v2 contract.

No saved data changes on upgrade; library, reminders, review decisions, Download Manager records and the Galactic Library pairing are kept.

## 1.2.1

Download Manager beta maintenance:

- When you own the same bundle more than once, plans still download it once, and now keep the copy you already downloaded. Humble's updated files and repairs for that copy are planned instead of being skipped in favor of a copy you never downloaded. In a backup folder shared by both purchases, an Update no longer downloads the whole bundle again.
- A Full backup check reads every copy of a file in its expected folder, so a repaired copy saved beside a damaged one counts as verified.
- If the download permission is missing when the browser starts, unfinished downloads are held for review instead of appearing in progress. Removing the permission holds only groups with unfinished files, so the held count no longer includes finished groups.
- A file whose download link arrives just as another file pauses the whole queue (for example while Humble asks for fewer requests) no longer loses one of its link attempts each time. Such repeated holds are still limited, and the file downloads normally once the queue continues.
- The Download Manager guide explains that downloads always go to the browser's download folder, and how to keep the Humble Library folder on another Windows drive with a directory junction.

No saved data changes on upgrade; the Download Manager keeps its existing on or off choice.

## 1.2.0

- **Download Manager beta.** Open it from the toolbar or Library and choose **Enable Download Manager**. Review downloads for a file, title, purchase, or selection. Choose format preferences and folder layouts, track queued work, and check an existing backup. The browser asks for download permission when you start transfers. Existing ownership and purchase data do not require the beta or this permission.
- Purchase-based layouts keep the files of a bundle together, including PDF and CBZ editions of comics. Activity separates completed downloads, saved files awaiting review, and transfers that failed or are blocked. Backup checks can remember an inspected copy you explicitly keep despite a mismatch.
- Returning Encore offers can show a bundle-level **Possible** badge on Books, Games, and Software pages. Hover or focus the badge to see the original purchase and a reminder that the current offer can have different contents and tiers.

The Download Manager starts disabled on fresh installations and upgrades from 1.1.3. Existing explicit beta choices are retained.

## 1.1.3

- A purchase change saved while Galactic Library is sending purchases to Humble Library is now always sent to Galactic Library in the same sync, including with Galactic Library 1.0.4. Previously both extensions could show Synced until the next change.
- Smaller consistency fixes with Fanatical Library: Bundles & Orders can show only purchases with no known purchase date; an imported title with no linked Library item offers Find in Library; expanded Library rows stay open after a reminder review or a media change; Dismiss all for unimported items asks for confirmation; the Library page panel is headed "Humble Library"; and restoring a backup no longer re-stamps the saved time of archived accounts, so repeating a restore changes nothing.

- The Library sync's Scan details offer Export scan report, as Fanatical Library's Orders panel does: a JSON file of counts, statuses, coverage and times (pages, saved and unverified items, media counts, purchase-date coverage, retries) for reporting a sync problem. It never contains titles, Library or purchase IDs, the sync ID, account names or keys.
- Options can load Galactic Library's own reminder list, for Humble or all providers, page through it and open it in Galactic Library, as Fanatical Library can. Loading only reads the list. The manual Send and Remove reminder controls remain under Advanced.

- Purchase dates use the same calendar day as Fanatical Library in Titles, Bundles & Orders, reminders and CSV catalogs: a timestamp shows its day in this browser's time zone, and a date saved without a time of day (exactly midnight UTC) shows that date instead of the day before in western time zones. Sorting by date lists titles and purchases without a known date last in both directions, so an unknown date is never shown as the oldest purchase. Saved dates are unchanged.

- Key reminders follow the same rules as Fanatical Library. Active lists keys known not to be redeemed that are not dismissed, snoozed or past their deadline. Library keys whose redemption Humble does not report are now listed under Unknown key status instead of being left out, and earlier-import keys that need review move there from Active; expired keys stay under Expired. A Dismissed and snoozed view lists both. Library key cards show the purchase date matched from Order History, or say the date is unknown. A Library key and an earlier-import reminder are combined only when they point to the same Library item.
- Key and access reminders combine Humble Library observations and earlier imports in one searchable, scrollable list. Cards open the matching item or purchase when available and support dismissal, snoozing and restoration.

- Library backups include dismissed and snoozed key reminders and the wishlist. Restoring a backup adds it to the saved library instead of replacing it, as in Fanatical Library: purchases, Library sync records, titles, corrections, custom mappings, wishes and saved accounts already in the browser are kept and the backup fills in what is missing. A saved account that the backup does not contain stays as a saved account. Each key reminder keeps its newer decision. The backup format stays at version 9; older versions ignore the added wishlist. Manual title-list imports still replace the library after confirmation.

- The media type of a title known only from the Humble Library sync can be corrected in Library → Titles, as in Fanatical Library, including items whose media Humble does not list. The correction is saved for each of that title's Library items by their own Library ID, so later syncs keep it and no other title with the same name is changed. Corrected items are used for bundle-page checks and shared with Galactic Library with the corrected media (Galactic Library 1.0.4 keeps the media it first received for an item it already has; later Galactic Library versions apply each new correction); the synced record itself is unchanged, backups keep the correction and Reset to automatic removes it.
- Titles can be filtered to Bought more than once, using the same purchase count as each title's heading, as in Fanatical Library.
- Options lists Keys in your Humble Library: keys the Library sync records as not yet redeemed on Humble, with the date Humble lists them as available until, and expired keys separately. Dismiss, snooze and restore change only this list, as in Fanatical Library. Activation on Steam or another store remains unknown. Reminders saved by earlier purchase imports are unchanged, and Galactic Library still receives these keys with an unknown key status.
- Options, saved-account help and documentation no longer send people to the retired purchase-page importer (Import new purchases, Rescan all purchases). Key reminders say they come from imports made before Humble changed its site and that Library syncs do not add them. Saved reminders are unchanged.
- A saved purchase that cannot be represented for sharing (control characters, a title over 500 characters, an unreadable date or an unsafe purchase identity) is left out and counted in the connection limitations instead of stopping Galactic Library from pairing with the whole account. An unsafe optional store link is dropped and the purchase is still shared. Saved records are not changed.

## 1.1.2

### Bundle pages

- Purchases synced from your Humble Library now count on redesigned bundle pages and in the catalogue. A second copy can show as **Owned ×2**. Overlap with earlier imports counts once, and copies from other stores do not increase the Humble count. A title in the same purchased bundle can match its shorter card title when Humble's Library adds a subtitle.
- The ownership panel stays clear of Humble's cart drawer, dialogs and pinned Add to Cart controls. On short screens the expanded panel scrolls within half the window height. Minimizing, expanding or moving it keeps current badges and results and lets any pending check finish.
- Tier changes and sync batches that only refresh saved purchases do less work. New or changed purchases still update open bundle pages.
- Galactic Library being absent or unable to check a media type no longer produces a false **Check incomplete**. Dotted game acronyms match the same game name without dots.

### Library sync and purchase dates

- Library sync recovers purchase dates from Humble Order History when a Library purchase can be matched unambiguously. Dates appear in Titles, Bundles & Orders and on bundle pages. Same-page Order History redirects no longer look like a sign-in failure.
- **Refresh purchase dates** checks the whole Order History without rereading the Library, so it can recover older dates as Humble restores orders. Existing dates are kept and ambiguous purchases stay undated. Options shows date coverage and can filter titles with no known purchase date.
- **Recently added** sorts by when the extension first synced each purchase. That date is separate from the purchase date and is retained by backups and repeat syncs. Earlier purchases without a first-synced date are listed after dated arrivals.
- A completed sync returns to an idle display after reload or navigation. The retired Order History importer points to the Library sync without showing account setup controls.

### Title catalogs and sharing

- JSON and CSV title catalogs include titles synced from the Humble Library. They are title lists for review or spreadsheets. Use Backup for a restorable copy of ownership and purchase data.
- CSV exports show **Purchased**, first and last purchase dates as single calendar dates, numeric purchase counts with a separate confidence column, and the full list of purchase dates. A Humble purchase does not establish key activation elsewhere.
- Confirmed empty **No Content** slots are excluded from title catalogs and Galactic Library purchase sharing. Original purchase evidence remains saved and genuine products with that name are still eligible.

## 1.1.1 — Sync from your Humble Library

Replaces the unpublished 1.1.0 candidate.


- Sync purchases from Humble's redesigned Library page. **Sync full Library** reads the whole Library, **Check recent purchases** picks up new orders, and syncs can be paused, cancelled and resumed later, even after a browser restart. Each batch is saved with its progress; sign-in, account, rate-limit and incomplete-coverage problems are explained with the next step. The old purchase-page importer, which Humble's redesign broke, now points here.
- Synced purchases are stored separately from purchases imported before the redesign, and are checked against the signed-in Humble account. Nothing is removed or replaced. Gifted, revoked and temporary-access items are not counted as purchases, and Steam or other key activation stays Unknown.
- Synced purchases take part in bundle-page ownership checks, including comics, books, audiobooks, software and DRM-free games. Media comes from the download type and file formats Humble lists, as the old importer used; purchases saved before this version use the same title's media from earlier imports or an explicit Book, Comics or Software Bundle name. Anything else stays Unknown and is not guessed. The existing matching rules still keep sequels, other editions, omnibuses and unrelated titles apart, and a Humble Steam key is shown as Purchased, not activated.
- Synced purchases are shared with Galactic Library through the existing automatic purchase sync, once a Library sync finishes. A title already shared from earlier imports is not sent again; only further copies are, so repeat purchases stay distinct without doubling. Records Galactic Library sends back are recognised and never become imported purchases. Items with unknown media and videos are not shared.
- A first install can sync without an earlier import. Extension options, the toolbar popup and the Titles and Bundles & Orders views now show synced purchases, including titles that exist only in the Humble Library. Likely matches between earlier imports and synced purchases are combined in Bundles & Orders for display only.
- Game bundle pages show ownership again on Humble's redesigned pages: every game is read from its card, with its tier. Page controls such as Select your bundle and Adjust Donation are never counted as items, and if a card can't be read the page says so instead of showing a partial list.
- Extension options stay current while a sync runs in another tab: new purchases, titles and links appear without reloading, keeping your view, search, filters, page and expanded rows. Progress alone updates only the sync summary.
- Titles shows how many times you bought each title, counting earlier imports and Humble Library purchases together without counting one purchase twice ("at least" when that cannot be told). An expanded title lists each purchase with **Open on Humble** for copies in your Humble Library, opening the item's own page and shown as Purchased. Repeat purchases and uncertain matches stay separate. Titles known only from earlier imports, and gifted, revoked or temporary items, have no link.
- Key reminders no longer use Humble's retired order links. **Open in Humble Library** goes to the purchase that is likely the same order, or to the item itself when exactly one matching key is listed. Repeat purchases, ambiguous orders and orders without a Library match open the Library instead. The order-link setting was removed.

No new permissions, network destinations or extra Humble requests: the sync reads humblebundle.com in the signed-in tab, and the purchase-sync protocol is unchanged. Purchases synced with 1.1.0 should be synced again in full once so their media can be identified.

## 1.0.3 — automatic local sharing

- Automatically pair the sole saved provider account on each side, including populated libraries; retain relationships over sharing OFF/ON. Preserve valid historical Humble key dates and isolate malformed optional observations. Correct sharing checkbox alignment and actionable connection diagnostics.

- Discover official Galactic Hamster companions automatically and share supported saved purchases locally by default. Upgrade legacy setup states without treating them as explicit opt-outs; remember the new sharing setting across restart and library restore.
- Preserve verified account mappings, additive purchase/history merges and save-time authorization. Ambiguous populated accounts still need a one-time account decision in Advanced.
- Keep standalone imports and reminders available without GL; share supported additional HB reminders through the mapped account without duplicate native reminders. No key values or provider credentials are shared.

## 1.0.2 — Release candidate

- Save independently verified Humble purchases when another purchase cannot be read, preserving earlier purchases, history and manual corrections. Unresolved purchases remain retryable; account/session conflicts still prevent unsafe saves.
- Improve first-account recovery and retain normal incremental imports after valid saved purchases. Partial purchase additions can reach Galactic Library through the existing consented synchronization protocol.
- Clarify the privacy policy's explicitly enabled Software diagnostic export, which can contain product titles and bundle names.

Prepared locally for review; not submitted or published. No new permissions, ownership/matching rules or synchronization protocol changes since published 1.0.1.

## 1.0.1

- Request `unlimitedStorage` in Chrome and Firefox so large local libraries and purchase histories are not blocked by the normal extension-storage quota. Import validation and single-write commits remain unchanged; failed writes preserve previous purchases and manual corrections. Disk exhaustion and browser-wide storage failures remain possible.

## 1.0.0 ? Local release candidate

- Import Humble books, comics, games, audiobooks and supported software into a browser-local library and refresh newly saved purchases.
- Check supported Humble bundles with conservative Owned, New, Possible and Partial badges, source explanations and tier summaries.
- Use standalone checks without Galactic Library, or connect optional external-library matching and explicitly authorized saved-purchase synchronization.
- Keep routine imports simple with an optional account nickname; preserve separate saved accounts, purchase history and local backups.
- Save supplied Humble purchase prices, currency and history locally for provenance and value summaries. Financial-data disclosure remains applicable even though no developer server receives this information.

Prepared locally; not yet published. Uncertain editions and temporary or historical-only access do not become confirmed ownership.

## Earlier development notes

- Adds manual, account-scoped entitlement reminder sharing with Galactic Library using opaque references and narrow status/date DTOs; complete staged uploads preserve previous reminders on failure and never claim destination activation.
- Adds installed-extension checks in Chrome and Firefox plus storefront fixtures in both browsers and a real Chrome HB-to-GL exchange. Includes the Firefox restore dependency and rejects destructive incomplete full-scan commits in the background writer.

- Detects audiobook listings and individual audiobook items on Humble Books pages for media-separated local and Galactic Library comparisons. Exact confirmed external ownership is labelled Owned elsewhere; temporary access remains a review candidate. Software companion lookup now requires the API to explicitly advertise support.

- Defines full-rescan reconciliation: only complete successful scans replace current Humble items, purchase summaries, and reminders; manual titles remain protected, failed scans retain previous entries and schedule retries, and historical purchase evidence is archived separately in version-7 backups.

- Fixes the key-reminder discovery failure handler so failed purchase fetches increment aggregate failure counts and allow the remaining report to complete.

- Separates manual title-list import from backup restore. Version-6 backups preserve purchase provenance, purchases, reminders, import/scan state, and mappings; restores replace previous library state without retaining unrelated reminders.

- Adds a Diagnostics-only, privacy-preserving purchase-navigation report for adapting individual-order links to Humble's current Purchases markup.
- Presents key reminders as an expiry-organized action queue with an **Open purchase** control, plus an explicit opt-in direct-order route for users who accept a purchase identifier in the Humble URL and browser history to avoid popup requirements.
- Integrates key-reminder checks into purchase imports: new imports inspect new and pending purchases, while **Rescan every purchase** establishes the complete reminder baseline.
- Adds a separately packaged Firefox desktop Manifest V3 build while retaining the existing Chrome manifest and package unchanged. Automated installed-runtime and storefront checks now cover Firefox; signed-release and live-account smoke testing remain part of AMO preparation.
- Adds first-class Humble Software support for purchases, bundle pages, and the Software catalogue.
- Preserves `software` item kinds through local backup import/export and reports them in the options-page library summary.
- Treats exact Software titles as owned and explicit version variants as Possible rather than Owned.
- Performs one full local entitlement backfill after upgrade to distinguish earlier Humble Software records from games, including GameMaker project deliveries and generic entitlements from explicitly named Software Bundles.
- Adds a local, redacted Software product-classification discovery report for diagnosing real Humble purchase metadata without exposing keys, URLs, or raw purchase responses.

## 0.1.0

Initial Chrome Web Store release candidate.

- Imports eligible Humble books, comics, and detected game entitlements into local browser storage.
- Compares library titles with Humble Books and Games listings, including exact, partial-range, and conservative possible matches.
- Shows owned-title provenance and supports local export and complete data clearing.
- Identifies purchased and partially purchased offers in Humble's Books, Games, and Bundles catalogues.
- Sorts catalogue offers by time remaining and provides catalogue filters for purchased offers and offers ending within seven days.
- Sorts items within individual bundles naturally, offers a confirmed-new-items-only view, and recommends the lowest tier containing all confirmed-new items.
- Includes an optional diagnostics view for troubleshooting library comparisons and catalogue sorting.
- Limits extension activity to Humble Books, Games, and Purchases pages.
- Includes a deterministic, allowlisted release ZIP process.

Future Store uploads must increase the numeric version in `manifest.json` and add a matching changelog entry.
