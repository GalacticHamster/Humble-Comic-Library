/* Humble Library: historical Humble Bundle campaign dates (generated; do not edit).

   Built by scripts/campaign-index/build.mjs from Internet Archive (web.archive.org) captures of
   Humble Bundle's public landing pages. It holds factual campaign metadata only: bundle names,
   Humble's bundle identifiers, and campaign start and end dates. No page content, images or
   descriptions are included, and no personal purchase records. Humble Library uses these dates
   only to name download folders when no purchase date is known; it makes no network requests for
   them. "Humble Bundle" is a trademark of Humble Bundle, Inc.; see NOTICE.

   campaigns: [name, other names, identifier, start (UTC date), end (UTC date), category,
               precision: 'w' = stated campaign window, 's' = first and last capture showing it]
   observed:  periods covered by captures ('all' = pages listing every live bundle, 'live' = also
              pages naming only one live bundle). Outside them a campaign may be missing. */
(function (global) {
  'use strict';
  global.HumbleCampaignIndex = Object.freeze({
    format: 1,
    builtAt: "2026-12-08",
    observed: {"all":[],"live":[]},
    campaigns: [

    ]
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
