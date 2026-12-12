# Campaign date index

Humble's current Library lists purchases without purchase dates. Order History lists only some
orders, and the API that earlier importers used no longer answers, so a new installation without an
earlier HB library cannot date most historical purchases. Download folders can still carry a
meaningful approximate date: the start of the bundle's sale. `campaign-index.js` packages those
dates with the extension.

## What is packaged

`campaign-index.js` defines `HumbleCampaignIndex`:

| Field | Content |
|---|---|
| `format` | `1` |
| `builtAt` | Build date (UTC) |
| `campaigns` | `[name, other names, identifier, start, end, category, precision]` per campaign. Dates are UTC calendar dates. `precision` is `w` when the page stated the campaign window, `s` when only captures showing the bundle as live bound it (first and last sighting). |
| `observed` | Periods covered by usable captures: `all` for pages listing every live bundle, `live` also counting pages that name one live bundle. |

It contains only Humble's bundle names, Humble's bundle identifiers (`machine_name`), categories and
campaign dates. Page text, descriptions, images, prices and links are discarded during extraction
and never enter the index. The index is built without any personal data: the builder reads only
archive captures.

The extension makes no network request for these dates. The background loads the file like any
other script (about 0.1-0.3 MB).

## Use in the extension

`campaign-dates.js` (`HumbleCampaignDates.lookup`) is the only reader. `HumbleDownloads.purchaseDates`
consults it last, for purchases that neither a historical order nor Order History dates; the result
is `dateSource: 'campaign-date'` with `folderDate` set and `purchasedAt` left empty. See "Dates" in
`docs/download-management.md`. Campaign dates:

- name download folders only. They are never shown or stored as a purchase date, never decide that
  a file is new, and never replace an existing folder assignment or its year folder;
- come from a match of the purchase's Library name: the full name (ignoring case, punctuation and
  `&`/`and`), or else its distinctive part (without `Humble ... Bundle:` and a trailing
  `presented by`/`by` publisher) when that part has at least two words and ten characters;
- require exactly one campaign for the name. A name the index holds for campaigns starting more
  than 10 days apart (a rerun, an encore under the same name) is ambiguous and stays undated. A
  full-name match is never replaced by a distinctive-part match;
- are rejected when the campaign started after the purchase was first found by Library sync.

**False uniqueness.** One indexed campaign does not prove that a name was never reused: a rerun in a
period the archive did not capture is invisible. The evaluation reports the observed reuse rate and
the share of each year covered by captures. The residual risk is a folder named with the date of
the earlier or later campaign of the same name. It affects folder names only.

## Source and attribution

The data comes from archived captures of Humble Bundle's public pages in two web archives:

- **Common Crawl** (`index.commoncrawl.org`, `data.commoncrawl.org`): Humble's landing pages and
  bundle pages (`/books/<name>`, `/games/<name>`, `/software/<name>`) captured during each crawl,
  usually on many days of its two to three weeks.
- **Internet Archive Wayback Machine** (`web.archive.org`): captures of the landing pages
  (`/books`, the home page, `/games`, `/software`, `/bundles`), used for weeks no crawl covers.

These pages are first-party Humble content:
- since 2019 each page lists every live bundle with its identifier and exact start and end time
  (`landingPage-json-data`);
- 2018 home pages list the live bundles (`var mosaic = [...]`) with end dates only: each counts as
  a sighting at the capture time, and no start date is inferred from the end date;
- 2015-2018 landing and bundle pages carry the bundle's model (identifier, start, end) or a
  countdown;
- 2014 pages name the live bundle in the title, with a countdown;
- 2012-2013 home pages name it in the title only ("The Humble ... Bundle"), so those campaigns are
  sightings.

A bundle's own page stays online after its campaign ended. Its stated window is used, but it never
counts as a sighting of the bundle on sale, as an observed period, or as covering a week. Raw
Wayback Machine captures keep the original response's compression, which the builder decodes.

Common Crawl has no Humble pages from 2025 on (its crawls of 2025 and 2026 contain none); those
weeks come from the Wayback Machine. The Wayback Machine answered Node's `fetch()` with HTTP 429 and
reset connections arriving through a shared VPN exit; the builder uses a plain HTTPS client, and a
build is best run without a VPN.

Licensing review:
- Only factual metadata is redistributed (names, identifiers, dates). It is used to identify the
  person's own purchases. No archived page, text or image is redistributed.
- Bundle names may contain trademarks of Humble Bundle, Inc. and publishers; they are used only to
  identify the bundles (see `NOTICE`).
- The Internet Archive's terms of use (<https://archive.org/about/terms.php>) govern access to its
  collections. Its [rights guidance](https://help.archive.org/help/rights/) explains that archive
  access carries no assurance about underlying content rights. Common Crawl's terms of use (<https://commoncrawl.org/terms-of-use>, last updated
  2024-03-07) grant a limited licence to use its service, state that crawled content remains
  subject to its owners' terms and rights, and ask users to respect those rights; they do not
  address redistribution of facts derived from it. The builder accesses only public capture lists
  and records, one request at a time, pauses when a service throttles, and stops if throttling
  continues. A review of both terms is part of release validation before the index ships in a
  published version.
- No request goes to Humble Bundle for this data.

## Building and updating

```
node scripts/campaign-index/build.mjs            # build or update campaign-index.js
node scripts/campaign-index/build.mjs --emit-only  # rewrite campaign-index.js from the cache
node scripts/campaign-index/build.mjs --reextract  # re-read kept unrecognized pages, then rewrite
```

- **Cache.** `.cache/campaign-index/` (ignored by Git) holds the capture lists (`cc/<crawl>.json`
  for each crawl, `lists/<page>.json` for the Wayback Machine) and one line per processed capture
  with its extracted facts (`captures.jsonl`). Pages the extractor does not recognize are kept gzip-compressed (`raw/`)
  so that an extractor update can read them again (`--reextract`) without requests. Nothing in
  the cache is packaged.
- **Common Crawl first.** For each crawl since 2013 the builder lists Humble's landing and bundle
  page captures, then reads, per capture day, the largest home page (else another landing page,
  else a bundle page); before 2019 it also reads the books page of each day and the largest
  capture of each book bundle page. Records are read with HTTP range requests, 1.5 s apart by
  default (`--cc-pace`). A crawl's list is fetched once (published crawls do not change).
- **Wayback Machine for the remaining weeks.** The timeline is divided into 7-day slots; a slot
  that Common Crawl already covers is skipped. For each slot the builder takes the
  largest capture of the first page that has one (books first). A page listing every live bundle
  completes the slot for all categories. Before 2019 the pages show one live bundle of their own
  category, so game and software pages are also sampled every second slot. At most three requests
  are spent per slot and category; a failed capture is retried in later runs, up to three times.
- **Wayback Machine pacing.** One request at a time, 8 s apart by default (`--pace`). On throttling (HTTP 429/503 or
  reset connections) the builder pauses for 1, 5, 15, 30 and 60 minutes, escalating until 10
  requests in a row are answered; after six such pauses it stops. A later run resumes from the
  cache. A network error is retried once at once on a new connection first. A slower pace did not
  reduce the archive's resets in practice; the archive sustained about four captures a minute.
- **Incremental updates.** New crawls are listed and read; Wayback Machine capture lists older than
  7 days are extended with captures newer than the last cached one (`--refresh-lists` forces this). Processed captures are never requested
  again, so an update requests only new slots and earlier failures. The output is sorted, so a
  rebuild changes only affected lines.
- **Options.** `--source all|cc|ia`, `--since <date>` (default 2012-09-01), `--step <days>`, `--max <requests>`,
  `--cache <dir>`, `--out <file>`.
- **The output file.** Every run, including an interrupted one, rewrites `campaign-index.js` from
  its cache. Before packaging, confirm that the working copy is the intended version
  (`git status`, `git diff --stat campaign-index.js`); restore it from Git if a run should not
  change it.

## Release preparation

Each release that ships the index includes:
1. **An incremental update**: run the builder (without a VPN), review the change in campaign count
   and per-year capture coverage, and commit `campaign-index.js` on its own.
2. **An evaluation** against a library export with known purchase dates when one is available:
   no rise in wrong campaigns or ambiguous matches.
3. **A terms review** of the Internet Archive's and Common Crawl's terms of use (see Source and
   attribution), recorded with the release assessment. Release validation of a version that
   first ships the index is pending this review.
4. The packaged-index test in `tests/campaign-dates.test.mjs` (shape, columns, size, no personal
   fields) and the installed Chrome and Firefox checks.

## Evaluation

```
node scripts/campaign-index/evaluate.mjs <HB library export.json> --out <report.json> [--details <file>]
```

It takes purchase dates from the export's historical orders, through HB's own reconciliation, as
ground truth, then simulates a new installation: the extension's inventory code runs with the
export's Library observations only. The report gives coverage, matching tiers, ambiguity, days
between campaign start and purchase, purchases inside the campaign window, wrong campaigns
(purchase before the campaign or more than 60 days after it ended), a breakdown by purchase year,
the index's name-reuse rate and capture coverage by year. `--details` lists each purchase by name
for local review. Write both to an ignored location: they describe a personal library.

## Tests

`tests/campaign-dates.test.mjs` covers matching, precedence after purchase-date evidence, the
builder's extraction and merge on synthetic pages, and the packaged index's shape and content.
`tests/download-background.test.mjs` covers stable folders and year folders with campaign dates.
