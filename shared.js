// BEGIN SHARED MATCHING POLICY
(function installLibraryMatchingPolicy(global) {
  'use strict';
  const POLICY_VERSION = '2026-12-19.1';
  const NORMALIZER_VERSION = 2;
  const roman = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
  const TRADEMARK_SYMBOLS = /[\u2122\u2120\u00ae\u00a9]/gu;
  const SURNAME_PARTICLES = new Set(['le', 'la', 'de', 'del', 'della', 'di', 'da', 'du', 'des', 'dos', 'das', 'van', 'von', 'der', 'den', 'ten', 'ter', 'ibn', 'bin', 'binti', 'al', 'el', 'mc', 'mac', 'st', 'san', 'santa']);
  // Comic is a presentation category for books, never an identity assertion.
  const identityKind = kind => kind === 'comic' ? 'book' : kind;
  function presentationTitle(value, kind = 'book') {
    kind = identityKind(kind);
    // Strip trademark/service-mark/registered/copyright symbols before NFKC so ™/℠ do not expand to TM/SM.
    let title = String(value ?? '').replace(TRADEMARK_SYMBOLS, ' ').normalize('NFKC').toLowerCase().trim();
    if (kind === 'book') {
      const format = /\s+(?:\(digital\)|(?:[\[(]\s*)?(?:pdf|cbz|cbr|epub|mobi|kindle|tp|tpb|hc|hardcover|paperback|trade paperback|digital edition)(?:\s*[\])])?)\s*$/iu;
      while (format.test(title)) title = title.replace(format, '').trim();
      // A format token before a labeled volume is store presentation, not a subtitle.
      title = title.replace(/\s+tpb?\s+(?=vol(?:ume)?\.?\s+\d+\b)/gu, ' ');
    }
    title = title.replace(/&/gu, ' and ').replace(/\bvolume\b|\bvol\.?\b/giu, ' vol ')
      .replace(/['\u2018\u2019\u0060]/gu, '')
      .replace(/\d+(?:[.\-\u2013\u2014]\d+)+|[^\p{L}\p{N}\p{M}+#/]+/gu,
        part => /^\d/u.test(part) ? part.replace(/[\u2013\u2014]/gu, '-') : ' ')
      .replace(/\b(vol|issue)\s+(i|ii|iii|iv|v|vi|vii|viii|ix|x)\b/gu, (_match, unit, number) => unit + ' ' + roman[number])
      .replace(/\s+/gu, ' ').trim();
    // Limit zero padding to explicitly labeled whole book volumes.
    if (kind === 'book') {
      title = title.replace(/\bvol\s+0+(\d+)(?=\s|$)/gu, 'vol $1');
      // Only a leading article in a distinctive, explicitly numbered series is
      // presentation-equivalent. Short/generic and unnumbered works stay literal.
      const numbered = /^(?:the|a|an) (.+?) vol \d+(?= |$)/u.exec(title);
      if (numbered) {
        const generic = new Set(['the','a','an','and','of','in','to','for','with','book','books','guide','manual','introduction','collection','complete','edition','story','stories']);
        const words = new Set(numbered[1].split(' ').filter(word => /^\p{L}{3,}$/u.test(word) && !generic.has(word)));
        if (words.size >= 2 || [...words].some(word => word.length >= 8)) title = title.replace(/^(?:the|a|an) /u, '');
      }
    }
    return title;
  }
  function ownershipTitleKeys(title, kind = 'book') {
    kind = identityKind(kind);
    const keys = [presentationTitle(title, kind)];
    if (kind === 'book' && /\s*\(plus extra content\)\s*$/iu.test(title)) {
      keys.push(presentationTitle(String(title).replace(/\s*\(plus extra content\)\s*$/iu, ''), kind));
    }
    return [...new Set(keys.filter(Boolean))];
  }
  function fullTitleMatches(offered, stored, kind = 'book') {
    const key = presentationTitle(offered, kind);
    return Boolean(key && ownershipTitleKeys(stored, kind).includes(key));
  }
  // A bounded game-only barrier, not numeral normalization or identity proof.
  function gameInstallmentConflict(left, right, kind = 'book') {
    if (kind !== 'game') return false;
    const parts = value => {
      // A subtitle/known edition can qualify an installment, but never erase it.
      let title = presentationTitle(String(value ?? '').split(/:\s+/u)[0], 'game');
      const qualifier = /\s+(?:(?:digital deluxe|deluxe|gold|platinum|ultimate|standard|premium|definitive|legendary|anniversary|collectors?|enhanced|game of the year)(?: edition)?|complete edition|remastered|remake|goty|demo|trial|preview|sample|excerpt)$/u;
      while (qualifier.test(title)) title = title.replace(qualifier, '');
      const match = /^(.*?) ([1-9]\d?|(?=[ivx])x{0,3}(?:ix|iv|v?i{0,3}))$/u.exec(title);
      const base = match ? match[1] : title;
      // Leave years, decimals, model identifiers and explicitly labeled units
      // to their existing rules. Do not reinterpret arbitrary title numbers.
      if (!/^\p{L}+(?: \p{L}+)*$/u.test(base)
        || /\b(?:vol|volume|book|issue|part|chapter|episode|edition|version|revision|model|type|mark|mk|season)\b/u.test(base)
        || (base.split(' ').length < 2 && base.length < 5)) return null;
      const token = match?.[2];
      const number = !token ? null : /^\d+$/u.test(token) ? Number(token)
        : [...token].reduce((total, digit, index) => total + (roman[digit] < (roman[token[index + 1]] ?? 0) ? -roman[digit] : roman[digit]), 0);
      return {base, number};
    };
    const a = parts(left), b = parts(right);
    return Boolean(a && b && a.base === b.base && a.number !== b.number);
  }
  function relatedPresentationReason(left, right, kind = 'book') {
    const a = presentationTitle(left, kind), b = presentationTitle(right, kind);
    if (!a || !b || a === b) return '';
    const articles = value => value.replace(/\b(?:the|a|an)\b/gu, ' ').replace(/\s+/gu, ' ').trim();
    if (articles(a) && articles(a) === articles(b)) return 'The titles differ by an article; compare the library title.';
    const accents = value => value.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').normalize('NFC');
    if (accents(a) === accents(b)) return 'The titles differ in accents; identity needs review.';
    const numbering = value => value.replace(/(?<=\d)[.\-/](?=\d)/gu, ' ');
    if (numbering(a) === numbering(b)) return 'Numbering punctuation differs; review the library item.';
    const numerals = value => value.replace(/\b(i|ii|iii|iv|v|vi|vii|viii|ix|x)\b/gu, word => roman[word]);
    if (numerals(a) === numerals(b)) return 'The titles differ in general Roman numeral wording; identity needs review.';
    return '';
  }
  function relatedTitleKeys(value, kind = 'book') {
    const title = presentationTitle(value, kind);
    return [...new Set([
      title.replace(/\b(?:the|a|an)\b/gu, ' ').replace(/\s+/gu, ' ').trim(),
      title.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').normalize('NFC'),
      title.replace(/(?<=\d)[.\-/](?=\d)/gu, ' '),
      title.replace(/\b(i|ii|iii|iv|v|vi|vii|viii|ix|x)\b/gu, word => roman[word])
    ].filter(Boolean))].map(key => 'presentation:' + key);
  }
  // Peel a balanced trailing catalog qualifier without truncating nested runs.
  // Discovery only; exact titles and original metadata remain untouched.
  function trailingTitleQualifier(value) {
    const title = String(value ?? '').trim();
    if (!title.endsWith(')')) return {base:title, qualifier:''};
    let depth = 0;
    for (let i = title.length - 1; i >= 0; i--) {
      if (title[i] === ')') depth++;
      if (title[i] === '(' && --depth === 0) {
        if (i > 0) return {base:title.slice(0,i).trim(), qualifier:title.slice(i+1,-1)};
        break;
      }
    }
    return {base:title, qualifier:''};
  }
  // Discovery only: these parts never supply exact-title or edition identity.
  // Prefer explicit structure/semantic markers to a list of accepted titles.
  function revisionTitleParts(value, kind = 'book') {
    kind = identityKind(kind);
    const title = String(value ?? '').replace(TRADEMARK_SYMBOLS, ' ').normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const result = (base, qualifier = '') => ({base, qualifier});
    if (!['book', 'audiobook', 'software'].includes(kind)) return result(title);
    if (kind === 'software') {
      // Discovery only: retain all version/year/tier wording in exact titles.
      // Strip only explicit suffix labels, not arbitrary numbers or title words.
      const suffix = /\s+(?:[,;:\-\u2013\u2014]\s*)?((?:v(?:ersion)?\.?\s*\d+(?:\.\d+){0,3}|(?:19|20)\d{2}|(?:standard|pro(?:fessional)?|enterprise|community|studio|ultimate|personal|commercial|lite|elements|suite|premium|platinum|gold|deluxe)(?:\s+edition)?))\s*$/iu;
      let base=title, qualifier='',found;
      while ((found=suffix.exec(base)) && found.index>0) { qualifier=(found[1]+' '+qualifier).trim();base=base.slice(0,found.index).trim(); }
      if (qualifier) return result(base,qualifier);
    }
    // A series/run qualifier may follow an edition qualifier. Retain the
    // complete story title rather than treating everything after its colon as
    // an edition label.
    const catalog = trailingTitleQualifier(title);
    if (kind !== 'software' && catalog.qualifier && !/\b(?:edition|revision|version|format)\b/iu.test(catalog.qualifier)) {
      const inner = revisionTitleParts(catalog.base, kind);
      if (inner.qualifier) return result(inner.base, inner.qualifier + ' (' + catalog.qualifier + ')');
    }
    const marker = /\b(?:edition|ed\.?|revision|rev\.?|revised|updated|expanded|annotated|abridged|unabridged|version|release|printing|print|reprint|format|paperback|hardcover|hardback|softcover|ebook|e-book|digital|pdf|epub|mobi|cbz|cbr)\b|\b\d+e\b|\bv\d+(?:\.\d+)*\b/iu;
    // Delimiters identify the base even when an edition description is new.
    const bracket = /^(.*?)\s*[([]([^()[\]]+)[)\]]\s*$/u.exec(title);
    if (bracket?.[1]?.trim() && marker.test(bracket[2])) return result(bracket[1].trim(), bracket[2]);
    const structured = (kind === 'software'
      ? /^(.*?)\s*(?:[,;:]\s*|\s+[\-\u2013\u2014]\s+)(.+)$/u
      : /^(.*)\s*(?:[,;:]\s*|\s+[\-\u2013\u2014]\s+)(.+)$/u).exec(title);
    if (kind === 'software' && structured?.[1]?.trim() && marker.test(structured[2])) return result(structured[1].trim(), structured[2]);
    // Recognize undelimited edition suffixes before treating a story subtitle
    // as an arbitrary revision descriptor. Never consume unlabeled numbers.
    const editionTail = /\s+((?:(?:new|deluxe|revised|updated|expanded|annotated|anniversary|\d+(?:st|nd|rd|th))\s+)+(?:edition|ed\.?))\s*$/iu.exec(title);
    if (kind !== 'software' && editionTail) return result(title.slice(0,editionTail.index).trim().replace(/(?:[,;:]|\s+[-\u2013\u2014])$/u,'').trim(),editionTail[1]);
    // Numeric shorthand and bare revision/access/format labels.
    const tail = /\s+((?:(?:edition|ed\.?|revision|rev\.?|version|release|printing)\s+\d+(?:\.\d+)*|\d+e|v(?:ersion)?\.?\s*\d+(?:\.\d+)*|(?:revised|updated|expanded|annotated)(?:\s*(?:and|&)\s*(?:revised|updated|expanded|annotated))*(?:\s+(?:edition|ed\.?|version))?|(?:abridged|unabridged|paperback|hardcover|hardback|softcover|ebook|e-book|digital|pdf|epub|mobi|cbz|cbr)))\s*$/iu.exec(title);
    if (tail) return result(title.slice(0, tail.index).trim(), tail[1]);
    // English ordinals are compositional: twenty-first, one hundred and first,
    // eleventh and hundredth use the same rule; numeric ordinals are unbounded.
    const ordinal = '(?:first|second|third|(?:four|fif|six|seven|eigh|nin|ten|eleven|twelf|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|hundred|thousand|million|billion)th|(?:twent|thirt|fort|fift|sixt|sevent|eight|ninet)ieth)';
    const tens = '(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)';
    const compound = '(?:(?:one|two|three|four|five|six|seven|eight|nine) (?:hundred|thousand|million|billion)(?: and)? )?(?:'+tens+'[- ])?'+ordinal;
    const ordinalTail = new RegExp('\\s+('+compound+'|\\d+(?:st|nd|rd|th)?)$', 'iu');
    const ending = /\s+(?:(?:revised|updated|expanded|annotated|anniversary)\s+)*(?:edition|ed\.?|revision|version|printing)\s*$/iu.exec(title);
    if (ending) {
      const prefix = title.slice(0, ending.index).trim();
      const number = ordinalTail.exec(prefix);
      if (number) return result(prefix.slice(0, number.index).trim(), title.slice(number.index).trim());
    }
    if (kind !== 'software' && structured?.[1]?.trim() && marker.test(structured[2])) return result(structured[1].trim(), structured[2]);
    return result(title);
  }
  function revisionWordingConflict(left, right, kind = 'book') {
    kind = identityKind(kind);
    if (!['book', 'audiobook', 'software'].includes(kind)) return false;
    const a = revisionTitleParts(left, kind), b = revisionTitleParts(right, kind);
    const revision = /\b(?:edition|ed\.?|revision|rev\.?|revised|updated|expanded|annotated|abridged|unabridged|version|release|printing|reprint)\b|\b\d+e\b|\bv\d+(?:\.\d+)*\b/iu;
    const titles = [presentationTitle(left, kind), presentationTitle(right, kind)];
    // Pairwise fallback: an unfamiliar trailing descriptor can still warn
    // when it explicitly labels a revision of the complete shorter title.
    for (const [base, longer] of [titles, [...titles].reverse()]) {
      if (base.replace(/\s/gu, '').length >= (kind === 'software' ? 8 : 4)
        && longer.startsWith(base+' ') && revision.test(longer.slice(base.length+1))) return true;
    }
    return Boolean((revision.test(a.qualifier) || revision.test(b.qualifier) || kind === 'software' && (a.qualifier || b.qualifier))
      && presentationTitle(a.base, kind).replace(/\s/gu, '').length >= (kind === 'software' ? 8 : 4)
      && presentationTitle(a.base, kind) === presentationTitle(b.base, kind)
      && presentationTitle(a.qualifier, kind) !== presentationTitle(b.qualifier, kind));
  }
  // Review-only packaging relationship: retain the complete story and its
  // franchise/scope; strip a bounded leading collection label only here.
  // These keys must never be used for Exact identity or ownership.
  function collectionTitleParts(value, kind = 'book') {
    kind = identityKind(kind);
    if (!['book', 'audiobook'].includes(kind)) return null;
    let title = revisionTitleParts(value,kind).base;
    const catalog = trailingTitleQualifier(title);
    if (catalog.qualifier) title = catalog.base;
    const colon = title.indexOf(':');
    const scope = colon < 0 ? '' : presentationTitle(title.slice(0,colon),kind);
    const story = colon < 0 ? title : title.slice(colon+1).trim();
    const label = /^(?:the\s+)?(?:complete|collected|expanded|deluxe|omnibus)(?:\s+edition(?:\s+of)?)?\s+/iu.exec(story);
    return {scope,story:presentationTitle(label ? story.slice(label[0].length) : story,kind),collection:label?.[0].trim()??''};
  }
  function collectionTitleRelation(left, right, kind = 'book') {
    const a=collectionTitleParts(left,kind),b=collectionTitleParts(right,kind);
    if (!a || !b || !(a.collection || b.collection) || a.scope!==b.scope || a.story!==b.story) return '';
    const generic=new Set(['the','a','an','and','of','in','to','for','with','book','books','guide','complete','collection','collected','introduction','manual','edition','deluxe','omnibus','expanded']);
    if (!a.story.split(' ').some(word=>word.length>=4 && /\p{L}/u.test(word) && !generic.has(word))) return '';
    return 'Related collection title; edition and included contents need review.';
  }
  // Review-only collection structure. Never used for full-title identity.
  function numberedCollectionRelation(left, right, kind = 'book') {
    kind = identityKind(kind);
    if (!['book', 'audiobook'].includes(kind)) return null;
    const parts = value => {
      let title = String(value ?? '').normalize('NFKC').trim();
      const format = /\s+(?:[\[(]\s*)?(?:digital|digital edition|tp|tpb|hc|paperback|hardcover|trade paperback|pdf|epub|cbz|cbr)(?:\s*[\])])?\s*$/iu;
      while (format.test(title)) title = title.replace(format, '').trim();
      const match = /^(.*?)\b(?:vol(?:ume)?\.?|book)\s*(\d+(?:\.\d+)?)(?=$|\s|:)/iu.exec(title);
      if (!match) return { series: presentationTitle(title, kind), unit: '', subtitle: '', run: '' };
      const tail = title.slice(match[0].length).trim();
      // Do not reinterpret ranges, unlabeled prose, or multiple units.
      if (tail && !tail.startsWith(':')) return null;
      const run = /\((\d{4}(?:\s*[-\u2013\u2014]\s*\d{4})?)\)/u.exec(match[1]);
      let series = match[1].replace(/\(\d{4}(?:\s*[-\u2013\u2014]\s*\d{4})?\)/gu, '').replace(/[,;:\s]+$/u, '');
      series = series.replace(/\s+(?:deluxe|new|revised|updated|expanded|\d+(?:st|nd|rd|th)?)\s+edition$/iu, '');
      const text = tail.replace(/^:\s*/u, '');
      const editionOnly = /^(?:(?:new|deluxe|revised|updated|expanded|annotated|\d+(?:st|nd|rd|th)?)\s+)*(?:edition|ed\.?)$/iu.test(text);
      const subtitle = revisionTitleParts(editionOnly ? '' : text, kind);
      return { series: presentationTitle(series, kind), unit: unitKey(match[2]),
        subtitle: presentationTitle(subtitle.base, kind), run: run ? presentationTitle(run[1], 'unit') : '' };
    };
    const a = parts(left), b = parts(right);
    if (!a || !b || !(a.unit || b.unit)) return null;
    if (a.unit && b.unit && a.unit !== b.unit) return '';
    if (a.series !== b.series) return null;
    if (a.run && b.run && a.run !== b.run) return '';
    const generic = new Set(['the', 'a', 'an', 'and', 'of', 'in', 'to', 'for', 'with', 'book', 'books', 'guide', 'complete', 'collection', 'introduction', 'manual']);
    const distinctive = new Set(a.series.split(' ').filter(word => /\p{L}/u.test(word) && word.length >= 3 && !generic.has(word)));
    if (distinctive.size < 2) return null;
    if (a.subtitle && b.subtitle && a.subtitle !== b.subtitle) return '';
    return 'Related distinctive series with compatible or unspecified volume; subtitle, run or edition identity needs review.';
  }
  function personKey(value) {
    let name = String(value ?? '').normalize('NFKC').toLowerCase().trim();
    name = name.replace(/\s*\((?:author|writer|artist|illustrator|editor|translator|pencill?er|inker|colorist|colourist|letterer)\)\s*$/u, '').trim();
    const comma = /^([^,]+),\s*([^,]+)$/u.exec(name);
    if (comma) name = comma[2] + ' ' + comma[1];
    return name.replace(/['\u2018\u2019]/gu, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  }
  function splitPersonName(tokens) {
    let surnameStart = tokens.length - 1;
    while (surnameStart > 1 && SURNAME_PARTICLES.has(tokens[surnameStart - 1])) surnameStart--;
    return {
      given: tokens[0],
      middle: tokens.slice(1, surnameStart),
      surname: tokens.slice(surnameStart).join(' ')
    };
  }
  function authorNameVariant(left, right) {
    const a = personKey(left), b = personKey(right);
    if (!a || !b) return false;
    const accent = name => name.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').normalize('NFC');
    if (accent(a) === accent(b)) return true;
    const l = a.split(' '), r = b.split(' ');
    if (l.length < 2 || r.length < 2) return false;
    if ([...l].sort().join(' ') === [...r].sort().join(' ')) return true;
    const lp = splitPersonName(l), rp = splitPersonName(r);
    if (lp.surname !== rp.surname) return false;
    const given = (x, y) => x === y || x.length === 1 && y.startsWith(x) || y.length === 1 && x.startsWith(y);
    if (!given(lp.given, rp.given)) return false;
    // An omitted middle name is missing information; two explicit incompatible
    // middle names are not silently equivalent. Initials remain review-only.
    return !lp.middle.length || !rp.middle.length || lp.middle.length === rp.middle.length && lp.middle.every((name, index) => given(name, rp.middle[index]));
  }
  function authorRelation(left = [], right = []) {
    const a = (Array.isArray(left) ? left : [left]).map(personKey).filter(Boolean);
    const b = (Array.isArray(right) ? right : [right]).map(personKey).filter(Boolean);
    if (!a.length || !b.length) return 'missing';
    if (a.some(name => b.includes(name))) return 'same';
    if (a.some(name => b.some(other => authorNameVariant(name, other)))) return 'variant';
    return 'different';
  }
  function authorNames(authors, contributors = []) {
    const rows = Array.isArray(contributors) ? contributors : [];
    const writers = rows.filter(row => /^(?:author|writer|story|story writer)$/iu.test(String(row?.role ?? '').trim()))
      .map(row => row?.name).filter(name => typeof name === 'string' && name.trim());
    // Known writer roles take precedence over a mixed creator list. An artist
    // shared by two books must not conceal explicitly different writers.
    const values = writers.length ? writers : Array.isArray(authors) ? authors : [authors];
    return [...new Set(values.filter(name => typeof name === 'string' && name.trim()).map(name => name.trim()))];
  }
  function ambiguousWorks(records, fields, barrier = () => false) {
    return records.some((left, index) => records.slice(index + 1).some(right => {
      if (barrier(left, right)) return true;
      const a = fields(left), b = fields(right);
      if (authorRelation(a.authors, b.authors) === 'different') return true;
      return ['run', 'unitType', 'unit', 'volume', 'issue'].some(field => a[field] && b[field]
        && (['unit', 'volume', 'issue'].includes(field) ? unitKey(a[field]) !== unitKey(b[field]) : personKey(a[field]) !== personKey(b[field])));
    }));
  }
  function unitKey(value) {
    const text = String(value ?? '').trim();
    const fraction = /^(\d+)\/(\d+)$/u.exec(text);
    if (fraction && Number(fraction[2])) return String(Number(fraction[1]) / Number(fraction[2]));
    return /^\d+(?:\.\d+)?$/u.test(text) ? String(Number(text)) : presentationTitle(text, 'unit');
  }
  global.LibraryMatchingPolicy = Object.freeze({ POLICY_VERSION, NORMALIZER_VERSION, presentationTitle, ownershipTitleKeys, fullTitleMatches,
    gameInstallmentConflict, relatedPresentationReason, relatedTitleKeys, trailingTitleQualifier, revisionTitleParts, collectionTitleParts, collectionTitleRelation, revisionWordingConflict, numberedCollectionRelation, personKey, authorRelation, authorNames, unitKey, ambiguousWorks });
}(globalThis));
// END SHARED MATCHING POLICY
/* Global helpers shared by the options page and Humble page overlay. */
(function attachHumbleLibraryHelpers(global) {
  'use strict';

  const FORMAT_WORDS = /\b(?:pdf|cbz|cbr|epub|mobi|kindle|digital\s+edition)\b/giu;
  const PRESENTATION_WORDS = /\b(?:preview|sample|read\s+now)\b/giu;
  const LIBRARY_ITEM_KINDS = new Set(['book', 'comic', 'game', 'software', 'audiobook', 'video', 'unclassified']);
  const ROMAN_NUMERALS = new Map([
    ['i', '1'], ['ii', '2'], ['iii', '3'], ['iv', '4'], ['v', '5'],
    ['vi', '6'], ['vii', '7'], ['viii', '8'], ['ix', '9'], ['x', '10']
  ]);

  function normalizeTitle(value) {
    let normalized = String(value ?? '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/&/gu, ' and ')
      .replace(FORMAT_WORDS, ' ')
      .replace(PRESENTATION_WORDS, ' ')
      .replace(/\bvolume\b|\bvol\.?\b/giu, ' vol ')
      .replace(/[’'`]/gu, '')
      .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
      .trim();

    normalized = normalized.replace(/\b(i|ii|iii|iv|v|vi|vii|viii|ix|x)\b/gu, (match) => ROMAN_NUMERALS.get(match) ?? match);
    return normalized.replace(/\s+/gu, ' ');
  }


  // Presentation equality is deliberately narrower than the discovery key:
  // Keep articles, general Roman numerals, preview labels and +/# symbols.
  // Roman numbers after an explicit volume/issue label are unit numbers.
  function presentationTitle(value, kind = 'book') { return global.LibraryMatchingPolicy.presentationTitle(value, kind); }

  function isComicItem(item) {
    if (!item || typeof item !== 'object') return false;
    const kind = String(item.kind || item.mediaType || '').toLowerCase();
    if (kind === 'comic') return true;
    if (kind !== 'book') return false;
    if (item.manualKind && item.manualKind !== 'comic') return false;
    const bundles = [item.sourceBundle, item.bundle?.title, ...(Array.isArray(item.provenance) ? item.provenance.map(p => p.sourceBundle || p.bundle?.title) : [])].filter(Boolean);
    if (bundles.some(b => /\b(?:comic|comics|manga|graphic\s+novel)s?\b/iu.test(b))) return true;
    const serialized = JSON.stringify(item);
    return /\b(?:cbz|cbr)\b/iu.test(serialized);
  }

  function relationTitleParts(value, kind) {
    let title = String(value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const revision = global.LibraryMatchingPolicy.revisionTitleParts(title, kind);
    if (revision.qualifier) title = revision.base;
    const edition = /\s*(?:[,;:\-\u2013\u2014]\s*)?((?:\d+(?:st|nd|rd|th)?|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|revised|updated|expanded|annotated|new|deluxe)(?:\s+(?:revised|updated))?\s+(?:edition|ed\.?))\s*$/iu;
    let hasEdition = Boolean(revision.qualifier);
    if (kind === 'software') {
      const version = /^(.*?)\s*(?:[,;:\-\u2013\u2014]\s*)?(?:v(?:ersion)?\.?\s*\d+(?:\.\d+){0,3}|(?:19|20)\d{2})\s*$/iu.exec(title);
      return { primary: normalizeTitle(version?.[1]?.trim() || title), hasVersion: Boolean(revision.qualifier || version?.[1]?.trim()), subtitle: false, qualifier: false, hasEdition: false };
    }
    const stripEdition = () => {
      const found = edition.exec(title);
      if (found && found.index > 0) { title = title.slice(0, found.index).trim(); hasEdition = true; }
    };
    stripEdition();
    const catalog = global.LibraryMatchingPolicy.trailingTitleQualifier(title);
    const qualifier = catalog.qualifier;
    if (qualifier && catalog.base) {
      hasEdition ||= edition.test(' ' + qualifier);
      title = catalog.base; stripEdition();
    }
    const subtitle = /^(.*?)\s*:\s+(.+)$/u.exec(title);
    return { primary: (kind === 'book' || kind === 'comic') ? presentationTitle(subtitle?.[1]?.trim() || title, kind) : normalizeTitle(subtitle?.[1]?.trim() || title), subtitle: Boolean(subtitle),
      complete: presentationTitle(title, kind), qualifier: Boolean(qualifier), hasEdition, hasVersion: false };
  }

  const CANDIDATE_STOP_WORDS = new Set(['the', 'a', 'an', 'and', 'of', 'to', 'in', 'for', 'with', 'by', 'vol', 'volume', 'edition', 'book', 'game', 'software']);
  function candidateTitleKeys(title, kind) {
    const words = normalizeTitle(title).split(' ').filter(word => word.length > 1 && !CANDIDATE_STOP_WORDS.has(word));
    const keys = [...words.map(word => 'word:' + word), ...global.LibraryMatchingPolicy.relatedTitleKeys(title, kind)];
    for (const word of words) if (word.length >= 7 && !/\p{N}/u.test(word)) {
      keys.push('start:' + word.slice(0, 3), 'end:' + word.slice(-3));
    }
    keys.push('primary:' + relationTitleParts(title, kind).primary);
    return [...new Set(keys)];
  }

  function closeTitleSpelling(left, right) {
    const a = Array.from(left); const b = Array.from(right);
    const limit = Math.min(a.length, b.length) >= 16 ? 2 : 1;
    if (Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > limit) return false;
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++) row[j] = Math.min(row[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (Math.min(...row) > limit) return false;
      previous = row;
    }
    return previous[b.length] <= limit;
  }

  // Candidate rules never prove ownership. Callers must still check media,
  // known authors, runs and numbered units before presenting these warnings.
  function possibleTitleRelation(left, right, kind = 'book') {
    if (global.LibraryMatchingPolicy.gameInstallmentConflict(left, right, kind)) return '';
    const a = normalizeTitle(left); const b = normalizeTitle(right);
    if (!a || !b) return '';
    const numbered = global.LibraryMatchingPolicy.numberedCollectionRelation(left, right, kind);
    if (numbered !== null) return numbered;
    const collection = global.LibraryMatchingPolicy.collectionTitleRelation(left, right, kind);
    if (collection) return collection;
    const presentation = global.LibraryMatchingPolicy.relatedPresentationReason(left, right, kind);
    if (presentation) return presentation;
    if (a === b) return 'Related title presentation; identity needs review.';
    if (global.LibraryMatchingPolicy.revisionWordingConflict(left, right, kind)) return 'Related complete base title with revision or version wording; identity needs review.';
    const access = value => value.replace(/\s+(?:preview|sample|excerpt|read now|demo|trial)$/iu, '').trim();
    if (access(a) === access(b)) return 'Related title, but preview/sample access does not establish the full product.';
    const numbers = value => (value.match(/\d+(?:\.\d+|\/\d+)?/gu) ?? []).join('|');
    const l = relationTitleParts(left, kind); const r = relationTitleParts(right, kind);
    if (['book', 'audiobook'].includes(kind) && l.complete && l.complete === r.complete && (l.qualifier || r.qualifier || l.hasEdition || r.hasEdition)) return 'One title is a shortened or qualified presentation of the other.';
    if (l.primary && l.primary === r.primary) {
      if (kind === 'software' && (l.hasVersion || r.hasVersion) && l.primary.replace(/\s/gu, '').length >= 8) return 'Related software title with different version labels.';
      if (kind === 'book' || kind === 'audiobook') {
        if (!(l.subtitle && r.subtitle) && (l.hasEdition || r.hasEdition)) return 'Related main title with different edition or subtitle wording.';
        // A bare title may have a longer store presentation, even if short.
        // Independently subtitled works are not inferred from a shared prefix.
        if (!(l.subtitle && r.subtitle) && (l.subtitle || r.subtitle || l.qualifier || r.qualifier)
          && l.primary.replace(/\s/gu, '').length >= 4) return 'One title is a shortened or qualified presentation of the other.';
        if (l.subtitle && r.subtitle) return '';
      }
    }
    if (kind === 'game') {
      const collection = value => {
        if (!/\b(?:collection|trilogy|complete pack|ultimate collection)\b/iu.test(value)) return '';
        return normalizeTitle(value).replace(/\b(?:the|complete|ultimate|collection|trilogy|pack)\b/gu, ' ').replace(/\s+/gu, ' ').trim();
      };
      for (const [base, other] of [[collection(left), b], [collection(right), a]]) {
        if (base.length >= 4 && (other === base || other.startsWith(base + ' '))) return 'This game may be included in the named library collection; contents need review.';
      }
    }
    // Do not turn different numbered releases/units into typo warnings.
    if (numbers(a) !== numbers(b)) return '';
    if (closeTitleSpelling(a, b)) return 'The titles have a small spelling difference; review the library item.';
    const words = value => new Set(value.split(' ').filter(word => !CANDIDATE_STOP_WORDS.has(word)));
    const aw = words(a); const bw = words(b);
    const overlap = [...aw].filter(word => bw.has(word)).length;
    if (Math.min(aw.size, bw.size) >= 3 && overlap / new Set([...aw, ...bw]).size >= 0.8) return 'The titles have a close word match; identity needs review.';
    return '';
  }

  function titleKey(value) {
    return normalizeTitle(value)
      .replace(/\b(?:the|a|an)\b/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  }

  function mediaOverrideKey(item) {
    if (!item || typeof item !== 'object') return null;
    const providerId = item.sourceItemId || item.providerItemId || (item.provenance?.[0]?.sourceItemId || item.provenance?.[0]?.providerItemId);
    const purchaseKey = item.purchaseKey || (item.provenance?.[0]?.purchaseKey);
    if (providerId) {
      return purchaseKey ? `${purchaseKey}:${providerId}` : providerId;
    }
    if (purchaseKey && item.title) {
      return `${purchaseKey}:${titleKey(item.title)}`;
    }
    return item.title ? `manual:${catalogItemKey(item)}` : null;
  }

  function normalizeLibraryImportItem(value) {
    const row = typeof value === 'string' ? { title: value } : value;
    if (!row || typeof row.title !== 'string' || !row.title.trim()) return null;
    const item = {
      title: row.title.trim(),
      sourceBundle: String(row.sourceBundle ?? '').trim(),
      ...bibliographicFields(row)
    };
    const kind = String(row.kind ?? '').trim().toLowerCase();
    // Older manual libraries have no kind and remain compatible as books.
    // Preserve only recognized kinds from an extension backup so malformed
    // input cannot create a category the comparison UI does not understand.
    if (LIBRARY_ITEM_KINDS.has(kind)) item.kind = kind;
    if (row?.automaticKind && LIBRARY_ITEM_KINDS.has(String(row.automaticKind).trim().toLowerCase())) {
      item.automaticKind = String(row.automaticKind).trim().toLowerCase();
    }
    if (row?.manualKind && LIBRARY_ITEM_KINDS.has(String(row.manualKind).trim().toLowerCase())) {
      item.manualKind = String(row.manualKind).trim().toLowerCase();
    }
    return item;
  }

  function uniqueStrings(values) {
    return [...new Set(values.filter(Boolean))];
  }

  function text(value, limit = 500) {
    return typeof value === 'string' || typeof value === 'number'
      ? String(value).normalize('NFKC').replace(/\s+/gu, ' ').trim().slice(0, limit) : '';
  }

  function names(value) {
    return uniqueStrings((Array.isArray(value) ? value : [value])
      .map(entry => text(typeof entry === 'object' ? entry?.name : entry))).slice(0, 50);
  }

  function validIsbn(value) {
    const isbn = text(value).toUpperCase().replace(/[-\s]/gu, '');
    if (/^\d{9}[\dX]$/u.test(isbn)) {
      if ([...isbn].reduce((sum, digit, index) => sum + (digit === 'X' ? 10 : Number(digit)) * (10 - index), 0) % 11) return '';
      const base = `978${isbn.slice(0, 9)}`;
      return base + ((10 - [...base].reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0) % 10) % 10);
    }
    if (!/^97[89]\d{10}$/u.test(isbn)) return '';
    return [...isbn].reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0) % 10 === 0 ? isbn : '';
  }

  // Catalog fields only. Purchase identifiers, keys and download URLs are never
  // copied into bibliographic requests or mapping evidence.
  function bibliographicFields(value) {
    const raw = value?.metadata ?? value ?? {};
    const fields = {};
    const authors = names(global.LibraryMatchingPolicy.authorNames(raw.authors ?? raw.author, raw.contributors));
    const isbn = names(raw.isbn ?? raw.isbns ?? raw.isbn13 ?? raw.isbn10).map(validIsbn).filter(Boolean);
    if (authors.length) fields.authors = authors;
    if (isbn.length) fields.isbn = uniqueStrings(isbn);
    for (const key of ['asin', 'workId', 'editionId', 'edition', 'language', 'series', 'seriesId', 'run', 'runId', 'volume', 'issue', 'unitType']) {
      const entry = text(raw[key]);
      if (entry) fields[key] = key === 'language' ? entry.toLowerCase() : entry;
    }
    return fields;
  }

  function createTitleCatalog(items) {
    if(!Array.isArray(items))throw new Error('Expected a title list.');
    return {format:'humble-title-catalog',version:1,items:items.map(row=>{
      const item=normalizeLibraryImportItem(row);
      if(!item)throw new Error('Invalid catalog title.');
      return {title:item.title,mediaType:item.kind??'book',...bibliographicFields(row)};
    })};
  }

  // describe(item) gives a title's purchases as Titles shows them ({count, exact, imported, library, names, dates});
  // without it, only the title's own imported records are counted.
  function createTitleCatalogCsv(items, describe = null) {
    const catalog=createTitleCatalog(items);
    const cell=value=>{
      let text=String(value??'');
      // Quoting alone does not prevent spreadsheet formula evaluation.
      if(/^[=+@\-\t\r]/u.test(text))text="'"+text;
      return '"'+text.replace(/"/gu,'""')+'"';
    };
    // A purchase recorded by an import or the Humble Library is Purchased. Whether a key was redeemed on its
    // store is not known from Humble records and is left out rather than repeated on every row.
    // Dates are calendar days (YYYY-MM-DD) as Options shows them (calendarDay); never inferred.
    const day=calendarDay;
    const rows=[['Title','Media type','Purchase status','First purchased','Last purchased','Purchase count','Purchase count confidence','Source','Bundle / purchase name','Purchase dates']];
    catalog.items.forEach((item,index)=>{
      const original=items[index];
      const records=typeof original==='string'?[]:original.provenance?.length?original.provenance:[original];
      // Without a description: the title's own imported records, one purchase per order key, else bundle name.
      const fallback=()=>{const purchases=new Map();
        for(const p of records){const bundle=String(p.sourceBundle??'').trim(),id=p.purchaseKey?'h:'+p.purchaseKey:bundle?'hn:'+bundle.toLowerCase():null;if(id&&!purchases.has(id))purchases.set(id,{name:bundle,date:p.purchasedAt??null});}
        return {count:purchases.size,exact:true,imported:purchases.size>0,library:false,purchases:[...purchases.values()]};};
      const p=describe?.(original)??fallback(),purchased=p.count>0;
      // One entry per purchase, earliest first; a purchase without a known date is listed last as "unknown".
      const time=value=>typeof value==='number'?value:typeof value==='string'?Date.parse(value):NaN;
      const purchases=p.purchases.map(x=>({name:String(x.name??'').trim(),time:time(x.date),date:day(x.date)}))
        .sort((a,b)=>{const x=Number.isFinite(a.time),y=Number.isFinite(b.time);return x&&y?a.time-b.time:x?-1:y?1:0;});
      const dated=purchases.filter(x=>x.date);
      rows.push([item.title,item.mediaType,purchased?'Purchased':'Not recorded as a purchase',dated[0]?.date??'',dated.at(-1)?.date??'',p.count,
        purchased?(p.exact?'Exact':'At least'):'',p.imported&&p.library?'Imported purchase and Humble Library':p.library?'Humble Library':p.imported?'Imported purchase':'Added manually',
        purchases.map(x=>x.name).join('; '),purchases.map(x=>x.date||'unknown').join('; ')]);
    });
    return '\uFEFF'+rows.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
  }

  function catalogItemKey(item) {
    const fields = bibliographicFields(item);
    const identity = Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => [name, Array.isArray(value) ? [...value].sort() : value]));
    return `${item.kind ?? 'book'}:${normalizeTitle(item.title)}${Object.keys(identity).length ? `:${JSON.stringify(identity)}` : ''}`;
  }

  function normalizeWishlist(value) {
    if (!Array.isArray(value) || value.length > 5000) throw new Error('Wishlist must contain at most 5,000 items.');
    const rows = value.map(row => {
      const item = normalizeLibraryImportItem(row);
      if (!item || item.title.length > 500) throw new Error('Each wishlist entry needs a title of at most 500 characters.');
      const kind = typeof row === 'string' ? 'book' : row.kind ?? 'book';
      if (!LIBRARY_ITEM_KINDS.has(kind)) throw new Error('Unsupported wishlist media type.');
      const weight = typeof row === 'string' ? 1 : row.weight ?? 1;
      if (!Number.isInteger(weight) || weight < 1 || weight > 100) throw new Error('Wishlist priority must be an integer from 1 to 100.');
      return { title: item.title, kind, weight, ...bibliographicFields(item) };
    });
    return [...new Map(rows.map(item => [catalogItemKey(item), item])).values()];
  }

  const BACKUP_VERSION = 9;
  const CURRENT_IMPORT_VERSION = 9;
  const LIBRARY_STATE_DEFAULTS = {
    libraryItems: [], purchaseSummaries: [], customCollectionMappings: [], libraryEntitlements: {version:1,scopes:[]},
    keyReminders: [], keyReminderScan: null, lastImport: null, mediaImportVersion: 1,
    historicalLibraryItems: [], historicalPurchaseSummaries: [], humbleProfileLabel: '', humbleAccountId: null, profileArchives: [], mediaTypeOverrides: {}, rejectedPurchaseItems: []
  };

  function backupRecord(value, fields, label, required = []) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
    const result = {};
    for (const [name, type] of Object.entries(fields)) {
      if (value[name] === undefined) continue;
      const field = value[name];
      if (field === null && type.endsWith('?')) result[name] = null;
      else if (typeof field === type.replace('?', '') && (typeof field !== 'number' || Number.isFinite(field))) result[name] = field;
      else throw new Error(`${label}.${name} has an invalid value.`);
    }
    for (const name of required) {
      if (typeof result[name] !== 'string' || !result[name].trim()) throw new Error(`${label}.${name} is required.`);
    }
    return result;
  }

  function backupArray(value, label, convert) {
    if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
    return value.map((record, index) => convert(record, `${label}[${index}]`));
  }

  const PROVENANCE_FIELDS = { providerItemId: 'string', title: 'string', sourceBundle: 'string', purchaseKey: 'string', purchasedAt: 'string?' };

  function entitlementFields(value) {
    const result = {};
    for (const field of ['entitlement', 'entitlementId', 'keyType', 'keyStatus', 'expiresAt', 'keyCheckedAt']) {
      if (!Object.hasOwn(value, field)) continue;
      const entry = value[field];
      if (['expiresAt', 'keyCheckedAt'].includes(field) && entry === null) { result[field] = null; continue; }
      if (typeof entry !== 'string' || entry.length > 500) throw new Error(`Invalid entitlement ${field}.`);
      if (field === 'entitlement' && !['direct-download', 'third-party-key'].includes(entry)
        || field === 'keyStatus' && !['unknown', 'unrevealed', 'revealed', 'expired', 'unavailable'].includes(entry)
        || ['expiresAt', 'keyCheckedAt'].includes(field) && (!/^\d{4}-\d{2}-\d{2}T/iu.test(entry) || !Number.isFinite(Date.parse(entry)))) throw new Error(`Invalid entitlement ${field}.`);
      result[field] = entry;
    }
    return result;
  }

  function normalizeFormat(f) {
    if (typeof f !== 'string') return '';
    const trimmed = f.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('.')) return trimmed.toLowerCase();
    if (/^[a-z0-9]{2,16}$/iu.test(trimmed)) return '.' + trimmed.toLowerCase();
    return trimmed;
  }

  function restoreBackupItem(value, label) {
    if (typeof value === 'string') {
      const item = normalizeLibraryImportItem(value);
      if (!item) throw new Error(`${label} needs a title.`);
      return item;
    }
    const item = { ...backupRecord(value, { ...PROVENANCE_FIELDS, kind: 'string', source: 'string', automaticKind: 'string', manualKind: 'string', delivery: 'string', streaming: 'boolean' }, label, ['title']), ...bibliographicFields(value), ...entitlementFields(value) };
    if (item.kind !== undefined && !LIBRARY_ITEM_KINDS.has(item.kind)) throw new Error(`${label}.kind is unsupported.`);
    if (item.automaticKind !== undefined && !LIBRARY_ITEM_KINDS.has(item.automaticKind)) throw new Error(`${label}.automaticKind is unsupported.`);
    if (item.manualKind !== undefined && !LIBRARY_ITEM_KINDS.has(item.manualKind)) throw new Error(`${label}.manualKind is unsupported.`);
    if (Array.isArray(value.formats)) {
      item.formats = [...new Set(value.formats.map(normalizeFormat).filter(Boolean))].sort();
    }
    if (value.provenance !== undefined) {
      item.provenance = backupArray(value.provenance, `${label}.provenance`, (record, path) => {
        const origin = { ...backupRecord(record, { ...PROVENANCE_FIELDS, delivery: 'string', streaming: 'boolean' }, path), ...entitlementFields(record) };
        if (origin.title === undefined && item.title !== undefined) origin.title = item.title;
        if (Array.isArray(record.formats)) {
          origin.formats = [...new Set(record.formats.map(normalizeFormat).filter(Boolean))].sort();
        } else if (Array.isArray(item.formats)) {
          origin.formats = item.formats;
        }
        if (origin.delivery === undefined && item.delivery !== undefined) origin.delivery = item.delivery;
        if (origin.streaming === undefined && item.streaming) origin.streaming = true;
        return origin;
      });
    }
    return item;
  }

  function restoreBackupState(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.format !== undefined && value.format !== 'humble-comic-library-backup'
      || !Number.isInteger(value.version) || value.version < 1 || value.version > BACKUP_VERSION) {
      throw new Error('Choose a supported Humble Library backup, not a manual title list.');
    }
    if(value.version>=9&&(!Object.hasOwn(value,'profileLabel')||!Object.hasOwn(value,'profileArchives')))throw new Error('Backup is missing account/profile evidence.');
    if (value.version >= 6) {
      for (const field of ['items', 'purchases', 'collectionMappings', 'keyReminders', 'keyReminderScan', 'lastImport', 'mediaImportVersion']) {
        if (!Object.hasOwn(value, field)) throw new Error(`Backup is missing ${field}.`);
      }
    }
    if (value.version >= 7 && (!Object.hasOwn(value, 'historicalItems') || !Object.hasOwn(value, 'historicalPurchases'))) {
      throw new Error('Backup is missing historical purchase evidence.');
    }
    const libraryItems = backupArray(value.items, 'items', restoreBackupItem);
    const purchaseSummaries = backupArray(value.purchases === undefined ? [] : value.purchases, 'purchases', (record, path) => backupRecord(record, {
      purchaseKey: 'string', sourceBundle: 'string', purchasedAt: 'string?', itemCount: 'number',
      pricePaid: 'number?', currency: 'string?', pricePerItem: 'number?', importVersion: 'number'
    }, path, ['purchaseKey']));
    const keyReminders = backupArray(value.keyReminders === undefined ? [] : value.keyReminders, 'keyReminders', (record, path) => {
      const reminder = backupRecord(record, {
        id: 'string', purchaseKey: 'string', title: 'string', sourceBundle: 'string', purchasedAt: 'string?',
        keyType: 'string', status: 'string', directRedeem: 'boolean', isExpired: 'boolean',
        expiresAt: 'string?', daysUntilExpiry: 'number?', checkedAt: 'string'
      }, path, ['id', 'purchaseKey', 'title']);
      if (!['unrevealed', 'needs-review'].includes(reminder.status)) throw new Error(`${path}.status is unsupported.`);
      return reminder;
    });
    let keyReminderScan = null;
    if (value.keyReminderScan != null) {
      keyReminderScan = backupRecord(value.keyReminderScan, { complete: 'boolean', checkedAt: 'string' }, 'keyReminderScan');
      if (typeof keyReminderScan.complete !== 'boolean') throw new Error('keyReminderScan.complete is required.');
      for (const field of ['purchaseKeys', 'baselinePurchaseKeys', 'failedPurchaseKeys']) {
        if (value.keyReminderScan[field] !== undefined) {
          keyReminderScan[field] = backupArray(value.keyReminderScan[field], `keyReminderScan.${field}`, (key, path) => {
            if (typeof key !== 'string' || !key.trim()) throw new Error(`${path} needs a purchase identifier.`);
            return key;
          });
        }
      }
    }
    const lastImport = value.lastImport == null ? null : backupRecord(value.lastImport, {
      importedAt: 'string', scannedPurchases: 'number', skippedKnown: 'number', addedTitles: 'number',
      addedGames: 'number', addedSoftware: 'number', addedAudiobooks: 'number', datesBackfilled: 'number',
      pricedPurchases: 'number', skippedPurchases: 'number', fullRescan: 'boolean', reconciled: 'boolean'
    }, 'lastImport');
    if (lastImport && value.lastImport.failedPurchaseKeys !== undefined) {
      lastImport.failedPurchaseKeys = backupArray(value.lastImport.failedPurchaseKeys, 'lastImport.failedPurchaseKeys', (key, path) => {
        if (typeof key !== 'string' || !key.trim()) throw new Error(`${path} needs a purchase identifier.`);
        return key;
      });
    }
    const mediaImportVersion = value.mediaImportVersion === undefined ? 1 : value.mediaImportVersion;
    if (!Number.isInteger(mediaImportVersion) || mediaImportVersion < 1 || mediaImportVersion > CURRENT_IMPORT_VERSION) {
      throw new Error('Unsupported media import scan version.');
    }
    const customCollectionMappings = global.HumbleCollectionMappings.validateCustomMappings(value.collectionMappings === undefined ? [] : value.collectionMappings);
    const historicalLibraryItems = backupArray(value.historicalItems === undefined ? [] : value.historicalItems, 'historicalItems', restoreBackupItem);
    const historicalPurchaseSummaries = backupArray(value.historicalPurchases === undefined ? [] : value.historicalPurchases, 'historicalPurchases', (record, path) => backupRecord(record, {
      purchaseKey: 'string', sourceBundle: 'string', purchasedAt: 'string?', itemCount: 'number',
      pricePaid: 'number?', currency: 'string?', pricePerItem: 'number?', importVersion: 'number'
    }, path, ['purchaseKey']));
    for(const purchase of [...purchaseSummaries,...historicalPurchaseSummaries])if(purchase.importVersion!==undefined&&(!Number.isInteger(purchase.importVersion)||purchase.importVersion<1||purchase.importVersion>CURRENT_IMPORT_VERSION))throw new Error('Unsupported purchase import version.');
    const humbleProfileLabel=value.profileLabel??'';
    if(typeof humbleProfileLabel!=='string'||humbleProfileLabel.length>100)throw new Error('Invalid profile label.');
    const profileArchives=backupArray(value.profileArchives??[], 'profileArchives', (entry,path)=>{
      if(typeof entry.profileLabel!=='string'||!entry.profileLabel||entry.profileLabel.length>100||entry.backup?.profileArchives?.length)throw new Error('Invalid archived profile.');
      // An archived account keeps the time it was saved; reading a backup never re-stamps it.
      const saved=typeof entry.backup?.exportedAt==='string'&&Number.isFinite(Date.parse(entry.backup.exportedAt))?entry.backup.exportedAt:undefined;
      return {profileLabel:entry.profileLabel,backup:createLibraryBackup(restoreBackupState({...entry.backup,profileArchives:[]}),saved)};
    });
    if(profileArchives.length>100)throw new Error('Too many archived profiles.');
    let mediaTypeOverrides = {};
    if (value.mediaTypeOverrides && typeof value.mediaTypeOverrides === 'object' && !Array.isArray(value.mediaTypeOverrides)) {
      for (const [key, kind] of Object.entries(value.mediaTypeOverrides)) {
        if (typeof key === 'string' && key.trim() && typeof kind === 'string' && LIBRARY_ITEM_KINDS.has(kind.trim().toLowerCase())) {
          mediaTypeOverrides[key.trim()] = kind.trim().toLowerCase();
        }
      }
    }
    const rejectedPurchaseItems = backupArray(value.rejectedPurchaseItems === undefined ? [] : value.rejectedPurchaseItems, 'rejectedPurchaseItems', (record, path) => {
      const rec = backupRecord(record, {
        title: 'string', purchaseKey: 'string', sourceBundle: 'string?', purchasedAt: 'string?', providerItemId: 'string?', reason: 'string?', entitlement: 'string?', delivery: 'string?', streaming: 'boolean'
      }, path, ['title', 'purchaseKey']);
      if (Array.isArray(record.formats)) {
        rec.formats = [...new Set(record.formats.map(normalizeFormat).filter(Boolean))].sort();
      }
      return rec;
    });
    if(value.accountId!=null&&!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value.accountId))throw Error('Invalid saved account identity.');
    const ids=[value.accountId,...profileArchives.map(a=>a.backup.accountId)].filter(Boolean).map(id=>id.toLowerCase());if(new Set(ids).size!==ids.length)throw Error('Duplicate saved account identity.');
    let libraryEntitlements={version:1,scopes:[]};
    if(global.HumbleLibraryEntitlements)libraryEntitlements=global.HumbleLibraryEntitlements.collection(value.libraryEntitlements);
    else if(value.libraryEntitlements?.scopes?.length)throw Error('Library entitlement validation is unavailable.');
    const reviews = Object.hasOwn(value, 'humbleKeyReviews') ? {humbleKeyReviews: checkedKeyReviews(value.humbleKeyReviews)} : {};
    // Optional in version 9 backups; older backups have no wishlist. Read by the restore operation only.
    if (value.wishlistItems !== undefined) normalizeWishlist(value.wishlistItems);
    return { humbleAccountId:value.accountId??null, libraryItems, purchaseSummaries, keyReminders, keyReminderScan, lastImport, mediaImportVersion, customCollectionMappings, historicalLibraryItems, historicalPurchaseSummaries, humbleProfileLabel, profileArchives, mediaTypeOverrides, rejectedPurchaseItems, libraryEntitlements, ...reviews };
  }

  // F-P2-10: exported backups never contain raw Humble account IDs. Library
  // scope identities are replaced by HMAC-SHA-256 values keyed by a local
  // installation secret that is never exported. On this installation a restore
  // maps them back to the saved raw IDs; elsewhere the next Library check
  // re-establishes them for that saved account (Presumption of Account Continuity).
  const INSTALL_SECRET_KEY = 'hclInstallSecret';
  const validSecret = v => Boolean(v && v.version === 1 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(v.secretId ?? '') && /^[0-9a-f]{64}$/u.test(v.secretHex ?? ''));
  async function installSecret(area) {
    const stored = (await area.get({ [INSTALL_SECRET_KEY]: null }))[INSTALL_SECRET_KEY];
    if (validSecret(stored)) return stored;
    const bytes = global.crypto.getRandomValues(new Uint8Array(32));
    const secret = { version: 1, secretId: global.crypto.randomUUID(), secretHex: [...bytes].map(b => b.toString(16).padStart(2, '0')).join('') };
    await area.set({ [INSTALL_SECRET_KEY]: secret });
    return secret;
  }
  // Read-only: comparisons never create a secret. Without one, no saved key can
  // come from this installation, so every key is treated as from another one.
  async function storedInstallSecret(area) {
    const stored = (await area.get({ [INSTALL_SECRET_KEY]: null }))[INSTALL_SECRET_KEY];
    return validSecret(stored) ? stored : null;
  }
  const keySecretId = value => typeof value === 'string' ? value.split(':')[1] ?? null : null;
  async function scopeIdKey(secret, raw) {
    const key = await global.crypto.subtle.importKey('raw', Uint8Array.from(secret.secretHex.match(/../gu).map(h => parseInt(h, 16))), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = await global.crypto.subtle.sign('HMAC', key, new TextEncoder().encode('humble-library-scope\u0000' + raw));
    return 'hmac:' + secret.secretId + ':' + [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const entitlementCollections = state => [state?.libraryEntitlements, ...(state?.profileArchives ?? []).map(entry => entry?.backup?.libraryEntitlements)].filter(c => c?.scopes?.length);
  const rawScopeIds = collections => new Set(collections.flatMap(c => c.scopes.flatMap(s => [s.principalId, s.userId])).filter(v => !global.HumbleLibraryEntitlements.isPseudonymous(v)));
  function withEntitlementCollections(backup, map) {
    const E = global.HumbleLibraryEntitlements;
    const swap = c => c?.scopes?.length ? E.mapScopeIds(c, map) : c;
    return { ...backup, ...(backup.libraryEntitlements ? { libraryEntitlements: swap(backup.libraryEntitlements) } : {}),
      profileArchives: (backup.profileArchives ?? []).map(entry => entry?.backup?.libraryEntitlements ? { ...entry, backup: { ...entry.backup, libraryEntitlements: swap(entry.backup.libraryEntitlements) } } : entry) };
  }
  async function exportLibraryBackup(state, area) {
    const backup = createLibraryBackup(state);
    if (!global.HumbleLibraryEntitlements || !entitlementCollections(backup).length) return backup;
    const secret = await installSecret(area), keys = new Map();
    for (const raw of rawScopeIds(entitlementCollections(backup))) keys.set(raw, await scopeIdKey(secret, raw));
    return withEntitlementCollections(backup, value => keys.get(value));
  }
  // Map keyed identities made by this installation back to raw IDs it already holds.
  async function rebindKeyedScopes(state, current, area) {
    const E = global.HumbleLibraryEntitlements;
    if (!E || !entitlementCollections(state).some(c => c.scopes.some(s => E.isPseudonymous(s.principalId) || E.isPseudonymous(s.userId)))) return state;
    const secret = await storedInstallSecret(area), known = new Map();
    if (secret) for (const raw of rawScopeIds(entitlementCollections(current))) known.set(await scopeIdKey(secret, raw), raw);
    // Keys from another installation (or a regenerated secret): the same saved account (same local
    // account ID) already re-established here keeps its current raw identity (continuity).
    // A key made by this installation that matches no identity held here is affirmative evidence
    // of a different Humble account: it stays keyed (never combined by local account ID), and the
    // next Library check for that saved account asks the user to resolve it.
    const currentScopes = entitlementCollections(current).flatMap(c => c.scopes).filter(s => !E.isPseudonymous(s.principalId));
    for (const scope of entitlementCollections(state).flatMap(c => c.scopes)) {
      if (!E.isPseudonymous(scope.principalId) || known.has(scope.principalId)) continue;
      if (secret && [scope.principalId, scope.userId].some(value => E.isPseudonymous(value) && keySecretId(value) === secret.secretId)) continue;
      const same = currentScopes.filter(c => c.localAccountId.toLowerCase() === scope.localAccountId.toLowerCase());
      if (same.length === 1) { known.set(scope.principalId, same[0].principalId); known.set(scope.userId, same[0].userId); }
    }
    return withEntitlementCollections(state, value => known.get(value));
  }
  function createLibraryBackup(state, exportedAt = new Date().toISOString()) {
    const saved = { ...LIBRARY_STATE_DEFAULTS, ...state };
    return {
      version: BACKUP_VERSION, ...(saved.humbleAccountId?{accountId:saved.humbleAccountId}:{}), exportedAt, items: saved.libraryItems, purchases: saved.purchaseSummaries,
      collectionMappings: saved.customCollectionMappings, keyReminders: saved.keyReminders,
      keyReminderScan: saved.keyReminderScan, lastImport: saved.lastImport, mediaImportVersion: saved.mediaImportVersion,
      historicalItems: saved.historicalLibraryItems, historicalPurchases: saved.historicalPurchaseSummaries, profileLabel:saved.humbleProfileLabel, profileArchives:saved.profileArchives,
      mediaTypeOverrides: saved.mediaTypeOverrides ?? {}, rejectedPurchaseItems: saved.rejectedPurchaseItems ?? [],
      ...(Object.hasOwn(state, 'humbleKeyReviews') ? {humbleKeyReviews: checkedKeyReviews(state.humbleKeyReviews)} : {}),
      // Full backups carry the wishlist; saved-account snapshots do not, because the wishlist is not per account.
      ...(Object.hasOwn(state, 'wishlistItems') ? {wishlistItems: normalizeWishlist(state.wishlistItems ?? [])} : {}),
      libraryEntitlements: global.HumbleLibraryEntitlements ? global.HumbleLibraryEntitlements.collection(saved.libraryEntitlements) : saved.libraryEntitlements
    };
  }

  // Restore adds a backup to what this browser already saved. Records already saved here win and
  // the backup fills gaps, so an older backup never removes newer purchases, corrections or reminders.
  // Accounts match only by saved account identity, never by nickname; a saved account that the backup
  // does not contain is kept as a saved account rather than replaced.
  function mergeRecords(current, restored, key, combine = (older, newer) => newer) {
    const out = new Map();
    // Records sharing a key in the same list are combined too, never overwritten.
    for (const record of restored ?? []) { const k = key(record); out.set(k, out.has(k) ? combine(out.get(k), record) : record); }
    for (const record of current ?? []) { const k = key(record); out.set(k, out.has(k) ? combine(out.get(k), record) : record); }
    return [...out.values()];
  }
  // Combining two rows of the same title keeps every purchase. A row without provenance describes one purchase
  // with its own fields; when the two rows are different purchases, both become provenance entries instead of
  // the newer row replacing the older one.
  const originFields = ['title', 'sourceBundle', 'purchaseKey', 'purchasedAt', 'providerItemId', 'entitlementId', 'entitlement', 'delivery', 'streaming', 'formats', 'keyStatus', 'keyCheckedAt'];
  const purchaseIdentity = record => JSON.stringify([record.purchaseKey ?? '', record.providerItemId ?? '']);
  const hasPurchase = record => Boolean(record.purchaseKey || record.providerItemId);
  const ownOrigin = record => Object.fromEntries(originFields.filter(field => record[field] !== undefined).map(field => [field, record[field]]));
  // One purchase is one provenance entry, even when a backup saved it with older details.
  const originKey = origin => hasPurchase(origin) ? purchaseIdentity(origin) : JSON.stringify(origin);
  const withProvenance = (older, newer) => {
    const listed = record => record.provenance?.length ? record.provenance : null;
    if (!listed(older) && !listed(newer) && (purchaseIdentity(older) === purchaseIdentity(newer) || !hasPurchase(older) && !hasPurchase(newer))) {
      return older.provenance || newer.provenance ? { ...older, ...newer, provenance: mergeRecords(newer.provenance, older.provenance, originKey) } : { ...older, ...newer };
    }
    const known = new Set([...(listed(newer) ?? []), ...(listed(older) ?? [])].map(purchaseIdentity));
    const origins = record => listed(record) ?? (hasPurchase(record) && !known.has(purchaseIdentity(record)) ? [ownOrigin(record)] : []);
    return { ...older, ...newer, provenance: mergeRecords(origins(newer), origins(older), originKey) };
  };
  function mergeEntitlementCollections(current, restored) {
    const E = global.HumbleLibraryEntitlements;
    if (!E || !current?.scopes?.length) return restored;
    const key = s => JSON.stringify([s.principalId, s.userId]), scopes = new Map((restored?.scopes ?? []).map(s => [key(s), s]));
    for (const scope of current.scopes) {
      const old = scopes.get(key(scope));
      if (!old) {
        // A local account the backup binds to another Humble account keeps that binding; the current
        // account's own observations stay in its saved-account snapshot.
        if (![...scopes.values()].some(s => s.localAccountId.toLowerCase() === scope.localAccountId.toLowerCase())) scopes.set(key(scope), scope);
        continue;
      }
      const observations = new Map(old.observations.map(o => [E.identity(o), o]));
      for (const o of scope.observations) {
        const ref = E.identity(o), prior = observations.get(ref), newer = !prior || o.observedAt >= prior.observedAt ? o : prior;
        const first = [prior?.firstObservedAt, o.firstObservedAt].filter(Boolean).sort()[0];
        observations.set(ref, { ...newer, ...(first ? { firstObservedAt: first } : {}) });
      }
      const orders = old.orders || scope.orders ? { ...(old.orders ?? {}), ...(scope.orders ?? {}), lines: { ...(old.orders?.lines ?? {}), ...(scope.orders?.lines ?? {}) } } : undefined;
      scopes.set(key(scope), { ...old, observations: [...observations.values()], lastScan: scope.lastScan ?? old.lastScan, sync: scope.sync ?? old.sync, ...(orders ? { orders } : {}) });
    }
    return E.collection({ version: 1, scopes: [...scopes.values()] });
  }
  function mergeAccountState(current, restored) {
    const keys = rows => new Set((rows ?? []).map(catalogItemKey));
    const currentActive = keys(current.libraryItems), currentHistory = keys(current.historicalLibraryItems);
    return {
      ...restored,
      // The current saved state decides whether a title is current or in the history archive.
      libraryItems: mergeRecords(current.libraryItems, restored.libraryItems.filter(item => !currentHistory.has(catalogItemKey(item))), catalogItemKey, withProvenance),
      historicalLibraryItems: mergeRecords(current.historicalLibraryItems, restored.historicalLibraryItems.filter(item => !currentActive.has(catalogItemKey(item))), catalogItemKey, withProvenance),
      purchaseSummaries: mergeRecords(current.purchaseSummaries, restored.purchaseSummaries, p => p.purchaseKey),
      historicalPurchaseSummaries: mergeRecords(current.historicalPurchaseSummaries, restored.historicalPurchaseSummaries, p => p.purchaseKey),
      keyReminders: mergeRecords(current.keyReminders, restored.keyReminders, r => r.id),
      keyReminderScan: current.keyReminderScan ?? restored.keyReminderScan,
      lastImport: current.lastImport ?? restored.lastImport,
      // The lower version keeps older imported titles eligible for the media upgrade.
      mediaImportVersion: Math.min(current.mediaImportVersion ?? 1, restored.mediaImportVersion ?? 1),
      customCollectionMappings: mergeRecords(current.customCollectionMappings, restored.customCollectionMappings, m => m.collectionTitle.trim().toLowerCase()),
      mediaTypeOverrides: { ...(restored.mediaTypeOverrides ?? {}), ...(current.mediaTypeOverrides ?? {}) },
      rejectedPurchaseItems: mergeRecords(current.rejectedPurchaseItems, restored.rejectedPurchaseItems, r => JSON.stringify([r.purchaseKey, r.providerItemId ?? '', r.title])),
      libraryEntitlements: mergeEntitlementCollections(current.libraryEntitlements, restored.libraryEntitlements)
    };
  }
  function mergeRestoredLibrary(current, restored) {
    const id = value => value ? String(value).toLowerCase() : '';
    // Saved data that no longer passes backup validation is still kept as it is, never dropped.
    const snapshot = state => { const plain = { ...LIBRARY_STATE_DEFAULTS, ...state, profileArchives: [] }; try { return restoreBackupState(createLibraryBackup(plain)); } catch { return plain; } };
    const ownEntitlements = state => Boolean(state.humbleAccountId) && (state.libraryEntitlements?.scopes ?? []).some(s => id(s.localAccountId) === id(state.humbleAccountId) && s.observations.length);
    const hasData = state => Boolean(state.libraryItems?.length || state.historicalLibraryItems?.length || state.purchaseSummaries?.length || state.keyReminders?.length || ownEntitlements(state));
    const { wishlistItems, humbleKeyReviews, ...active } = current;
    const sources = [{ label: current.humbleProfileLabel, state: snapshot(active) },
      ...(current.profileArchives ?? []).map(entry => ({ label: entry.profileLabel, exportedAt: entry.backup.exportedAt, state: snapshot({ ...entry.backup, libraryItems: entry.backup.items, purchaseSummaries: entry.backup.purchases, historicalLibraryItems: entry.backup.historicalItems, historicalPurchaseSummaries: entry.backup.historicalPurchases, customCollectionMappings: entry.backup.collectionMappings, humbleAccountId: entry.backup.accountId ?? null, humbleProfileLabel: entry.profileLabel }) }))];
    let next = { ...restored, profileArchives: [...restored.profileArchives] };
    const labels = () => new Set([next.humbleProfileLabel, ...next.profileArchives.map(entry => entry.profileLabel)]);
    // Saved-account snapshots keep their original time, so repeating a restore changes nothing.
    const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
    for (const { label, state, exportedAt } of sources) {
      const sid = id(state.humbleAccountId);
      if (sid && sid === id(next.humbleAccountId)) { next = { ...mergeAccountState(state, next), profileArchives: next.profileArchives }; continue; }
      const index = sid ? next.profileArchives.findIndex(entry => id(entry.backup.accountId) === sid) : -1;
      if (index >= 0) {
        const entry = next.profileArchives[index], merged = mergeAccountState(state, restoreBackupState({ ...entry.backup, profileArchives: [] }));
        next.profileArchives[index] = { profileLabel: entry.profileLabel, backup: createLibraryBackup({ ...merged, humbleProfileLabel: entry.profileLabel, profileArchives: [] }, time(entry.backup.exportedAt)) };
        continue;
      }
      if (!hasData(state)) continue;
      const taken = labels(); let name = label || 'Account before restore';
      if (taken.has(name)) { const base = `${name} (before restore)`; name = base; for (let n = 2; taken.has(name); n++) name = `${base} ${n}`; }
      next.profileArchives.push({ profileLabel: name, backup: createLibraryBackup({ ...state, humbleProfileLabel: name, profileArchives: [] }, time(exportedAt)) });
    }
    if (next.profileArchives.length > 100) throw new Error('Too many saved accounts. Export a backup first.');
    // Library sync observations are saved per Humble account; keep every account's newer observations.
    next.libraryEntitlements = mergeEntitlementCollections(current.libraryEntitlements, next.libraryEntitlements);
    return next;
  }
  // Wishes already saved here win; the backup adds the ones that are missing.
  function mergeWishlists(current, restored) {
    const merged = new Map();
    for (const item of [...normalizeWishlist(restored ?? []), ...normalizeWishlist(current ?? [])]) merged.set(catalogItemKey(item), item);
    return normalizeWishlist([...merged.values()].slice(0, 5000));
  }

  function manualTitleImportState(value) {
    if (!Array.isArray(value) && (!value || typeof value !== 'object'
      || ['version', 'purchases', 'keyReminders', 'keyReminderScan', 'lastImport', 'mediaImportVersion', 'collectionMappings', 'historicalItems', 'historicalPurchases'].some((field) => Object.hasOwn(value, field)))) {
      throw new Error('Use Restore backup for exported backups. Import titles accepts a manual title list.');
    }
    const rows = Array.isArray(value) ? value : value.items;
    if (!Array.isArray(rows)) throw new Error('Expected a JSON title array or an object with an items array.');
    const unique = new Map();
    for (const row of rows) {
      const item = normalizeLibraryImportItem(row);
      if (!item) throw new Error('Every title-list entry needs a nonempty title.');
      unique.set(catalogItemKey(item), item);
    }
    return { ...LIBRARY_STATE_DEFAULTS, libraryItems: [...unique.values()], hclPurchaseFocus: null };
  }

  // Store identities stay separate from user-saved pairing configuration.
  const COMPANION_IDENTITIES=Object.freeze({
    hb:Object.freeze({name:'Humble Library',chrome:'bjjpfofmcmiipeghcbhdfjedpldmkcii',firefox:'humble-comic-library@galactichamster.com'}),
    gl:Object.freeze({name:'Galactic Library',chrome:'pdknncacndkicpogbebdfanniibnnpic',firefox:'galactic-library@galactichamster.com'}),
    fan:Object.freeze({name:'Fanatical Library',chrome:'ieoobffekgbfjfoiheejkfihneooiadb',firefox:'fanatical-library@galactichamster.com'})
  });
  function companionBrowser(runtime=globalThis.chrome?.runtime){return runtime?.getURL?.('').startsWith('moz-extension:')||runtime?.getManifest?.().browser_specific_settings?.gecko?'firefox':'chrome';}
  function builtinGalacticId(runtime=globalThis.chrome?.runtime){return COMPANION_IDENTITIES.gl[companionBrowser(runtime)];}
  function resolveGalacticId(saved,runtime=globalThis.chrome?.runtime){return String(saved??'').trim()||builtinGalacticId(runtime);}
  // A routing ID is not a participating connection. Only the browser's
  // specific no-receiver result or GL's explicit permission denial opts out;
  // timeouts, malformed replies and other transport errors remain failures.
  function galacticPermissionDenied(response) { return response?.ok===false && response.error==='This extension is not allowed to use the Galactic Library API.'; }
  async function galacticAvailability(send) {
    let timer;
    try {
      const response = await Promise.race([send({type:'PING',apiVersion:1}), new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Galactic Library did not respond within 30 seconds. It may be busy; retry the checks.')),30000);
      })]);
      if(galacticPermissionDenied(response))return {state:'unlinked'};
      if(response?.ok!==true || response.apiVersion!==1)return {state:'failed',error:response?.error || 'Galactic Library returned an incompatible availability response.'};
      const apiVersions = Array.isArray(response.apiVersions) ? response.apiVersions.filter(v => Number.isInteger(v) && v >= 1) : [1];
      return { state: 'participating', apiVersions, matchApiVersion: apiVersions.includes(2) ? 2 : 1 };
    } catch(error) {
      if(/^Could not establish connection\. Receiving end does not exist\.?$/iu.test(error?.message??''))return {state:'unavailable'};
      return {state:'failed',error:error?.message || 'Galactic Library availability could not be checked.'};
    } finally { clearTimeout(timer); }
  }
  function trustedGalacticSender(senderId,saved,runtime=globalThis.chrome?.runtime){return senderId===builtinGalacticId(runtime)||isExtensionId(saved)&&senderId===String(saved).trim();}
  function companionTargetProblem(id,runtime=globalThis.chrome?.runtime){
    const browser=companionBrowser(runtime);
    if(!isExtensionId(id))return 'Enter a valid Chrome extension ID or Firefox add-on ID.';
    if(browser==='chrome'&&!/^[a-p]{32}$/u.test(id))return 'This saved add-on ID is not a Chrome target. It is preserved; use a Chrome ID in Advanced settings.';
    // This is the sender manifest, not the receiver policy. Receiver restrictions
    // cannot be inferred locally; failed sends never prove the target is absent.
    return '';
  }

  async function testGalacticLink(send){
    const call=async message=>{
      let timer;
      try{
        const response=await Promise.race([send(message),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Connection timed out.')),30000);})]);
        if(response?.ok!==true)throw Error('Galactic Library rejected the request. Check Advanced pairing or update both extensions.');
        if(response.apiVersion!==1)throw Error('Incompatible Galactic Library API version. Update both extensions.');
        return response;
      }catch(error){if(/^(Connection timed out|Incompatible Galactic|Galactic Library rejected)/u.test(error.message))throw error;throw Error('Connection not verified. Install or enable Galactic Library, update both extensions, or check Advanced pairing. A receiver manifest may block custom IDs.');}
      finally{clearTimeout(timer);}
    };
    const ping=await call({type:'PING'}),status=await call({type:'GET_STATUS'});
    if(status.ready===false)throw Error('Galactic Library is not ready.');
    const mediaTypes=status.capabilities?.mediaTypes;
    if(mediaTypes!==undefined&&(!Array.isArray(mediaTypes)||!mediaTypes.every(type=>['game','book','audiobook','software'].includes(type))))throw Error('Incompatible Galactic Library capabilities.');
    return {appVersion:typeof ping.appVersion==='string'?ping.appVersion.slice(0,40):'',advertised:Array.isArray(mediaTypes),mediaTypes:mediaTypes??[]};
  }

  // Galactic Library's reminder list (GET_REMINDERS), validated as in Fanatical Library. Read-only: nothing is stored.
  async function reminderCall(send,message){
    let timer;
    try{
      const response=await Promise.race([send(message),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Connection timed out.')),30000);})]);
      if(response?.ok!==true)throw Error('Galactic Library rejected the request. Check pairing permission.');
      if(response.apiVersion!==1)throw Error('Incompatible Galactic Library API version.');
      return response;
    }catch(error){if(/^(Connection timed out|Incompatible Galactic|Galactic Library rejected)/u.test(error.message))throw error;throw Error('Galactic Library is unavailable. Check the link in Advanced settings.');}
    finally{clearTimeout(timer);}
  }
  async function loadCentralReminders(send,{provider='humble',offset=0,limit=50}={}){
    const providers=['steam','gog','epic','amazon-games','audible','kindle','amazon-video','fandango-at-home','kobo','manning','fanatical','humble','nintendo','playstation','xbox'];
    if(provider!==undefined&&provider!==''&&!providers.includes(provider)||!Number.isSafeInteger(offset)||offset<0||offset>1000000||!Number.isSafeInteger(limit)||limit<1||limit>200)throw Error('Invalid reminder page or provider.');
    const caps=(await reminderCall(send,{type:'GET_STATUS'})).capabilities;if(caps?.entitlementReminders!==true)throw Error('This Galactic Library version does not advertise entitlement reminders.');
    const response=await reminderCall(send,{type:'GET_REMINDERS',apiVersion:1,offset,limit,...(provider?{provider}:{})});
    const invalid=()=>{throw Error('Galactic Library returned an invalid reminder page.');};
    if(!Number.isSafeInteger(response.total)||response.total<0||response.total>10000000||!Array.isArray(response.reminders)||response.reminders.length!==Math.max(0,Math.min(limit,response.total-offset))||response.nextOffset!==(offset+limit<response.total?offset+limit:null)||response.nextOffset!==null&&response.nextOffset>1000000)invalid();
    const seen=new Set(),safeText=(value,max)=>typeof value==='string'&&value.trim()&&value.length<=max;
    const reminders=response.reminders.map(row=>{
      if(!row||!safeText(row.reminderRef,256)||!safeText(row.itemRef,256)||!safeText(row.title,500)||seen.has(row.reminderRef)||!providers.includes(row.provider)||provider&&row.provider!==provider||!['game','game-addon','software','audiobook','book','movie','tv','unknown'].includes(row.mediaType)||!['activation','key-expiry','key-unavailable','access-expiry','temporary-access'].includes(row.kind)||!['information','due-soon','attention'].includes(row.severity))invalid();
      if(row.dueAt!==null&&(typeof row.dueAt!=='string'||!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(row.dueAt)||!Number.isFinite(Date.parse(row.dueAt))||new Date(row.dueAt).toISOString().slice(0,10)!==row.dueAt.slice(0,10)))invalid();
      if(['key-expiry','access-expiry'].includes(row.kind)&&row.dueAt===null)invalid();
      if(row.keyStatus!==undefined||row.keyCheckedAt!==undefined){if(!['unknown','unrevealed'].includes(row.keyStatus)||typeof row.keyCheckedAt!=='string'||!Number.isFinite(Date.parse(row.keyCheckedAt)))invalid();}
      seen.add(row.reminderRef);return {reminderRef:row.reminderRef,itemRef:row.itemRef,title:row.title,provider:row.provider,mediaType:row.mediaType,kind:row.kind,dueAt:row.dueAt,severity:row.severity,...(row.keyStatus!==undefined?{keyStatus:row.keyStatus,keyCheckedAt:row.keyCheckedAt}:{}),...(row.source==='humble-companion'?{source:'humble-companion',reviewAvailable:false}:{})};
    });return {total:response.total,nextOffset:response.nextOffset,reminders};
  }

  function isExtensionId(value) {
    const id = String(value ?? '').trim();
    const chromeId = /^[a-p]{32}$/u;
    // AMO uses email-style Gecko IDs. Require a non-empty local part and a
    // dotted DNS-like domain rather than accepting arbitrary text.
    const geckoId = /^[a-z0-9](?:[a-z0-9._+-]*[a-z0-9])?@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/iu;
    return chromeId.test(id) || geckoId.test(id) || /^\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}$/iu.test(id);
  }


  // A dismissed, snoozed or restored key reminder. basis is the key status it was made for.
  function validKeyReview(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => ['action', 'basis', 'until', 'updatedAt'].includes(k))
      && ['active', 'dismissed', 'snoozed'].includes(value.action) && ['unrevealed', 'expired', 'needs-review'].includes(value.basis)
      && typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
      && (value.action === 'snoozed' ? typeof value.until === 'string' && Number.isFinite(Date.parse(value.until)) : value.until === null || value.until === undefined));
  }

  function checkedKeyReviews(value) {
    const entries = value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : null;
    if (!entries || entries.length > 50000 || entries.some(([ref, review]) => ref.length > 600 || !validKeyReview(review))) {
      throw new Error('Invalid key reminder review.');
    }
    return Object.fromEntries(entries.map(([ref, {action, basis, until, updatedAt}]) => [ref, {action, basis, until: until ?? null, updatedAt}]));
  }

  function normalizeSummaryPreferences(value={},strict=false) {
    const positions=['bottom-right','bottom-left','top-right','top-left'];
    if(strict&&(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['minimized','position'].includes(key))||Object.hasOwn(value,'minimized')&&typeof value.minimized!=='boolean'||Object.hasOwn(value,'position')&&!positions.includes(value.position)))throw new Error('Invalid bundle summary preferences.');
    return {minimized:value?.minimized===true,position:positions.includes(value?.position)?value.position:'bottom-right'};
  }

  // Product tokens are not purchase IDs, key-delivery IDs or positional fallbacks.
  function nativeHumbleProductId(record) {
    const prefix=record.purchaseKey+':product:',id=record.providerItemId;
    return typeof id==='string'&&id.startsWith(prefix)&&id.length>prefix.length&&!id.slice(prefix.length).startsWith('position-')?id.slice(prefix.length):null;
  }
  const metadataTitle=value=>String(value??'').replace(/\s+/gu,' ').trim().toLowerCase();
  const metadataOrigins=item=>item.provenance?.length?item.provenance:[item];
  function productMetadataConflict(previous,incoming) {
    const a=bibliographicFields(previous),b=bibliographicFields(incoming);
    for(const field of ['asin','editionId','edition','language','volume','issue','runId','unitType'])if(a[field]&&b[field]&&metadataTitle(a[field])!==metadataTitle(b[field]))return true;
    return Boolean(a.isbn?.length&&b.isbn?.length&&!a.isbn.some(id=>b.isbn.includes(id)));
  }
  function enrichMissingProductIds(state,evidence,{legacyImport=false}={}) {
    const index=new Map();for(const item of evidence)for(const p of metadataOrigins(item)){if(!p.purchaseKey)continue;const key=JSON.stringify([p.purchaseKey,metadataTitle(p.title||item.title)]),rows=index.get(key)??[];rows.push({item,p});index.set(key,rows);}
    const stats={examined:0,alreadyIdentified:0,missing:0,recovered:0,noIdAvailable:0,ambiguous:0,conflicts:0,existingIdentityConflicts:0,historicalRecovered:0,metadataEnriched:0},details=[];
    function enrich(items,historical){return items.map((item,row)=>{let changed=false,resolvedSource;const origins=metadataOrigins(item).map((p,origin)=>{
      if(!historical)stats.examined++;
      if(nativeHumbleProductId(p)||p.entitlementId&&!p.entitlementId.startsWith('position-')){if(!historical){stats.alreadyIdentified++;const sources=index.get(JSON.stringify([p.purchaseKey,metadataTitle(p.title||item.title)]))??[],ids=sources.filter(v=>nativeHumbleProductId(v.p)).map(v=>v.p.providerItemId);if(nativeHumbleProductId(p)&&ids.length&&!ids.includes(p.providerItemId)){stats.existingIdentityConflicts++;details.push({row,origin,title:p.title||item.title,reason:'existingIdentityConflict',candidateIds:ids.map(id=>id.slice((p.purchaseKey+':product:').length))});}}return p;}
      if(!historical)stats.missing++;
      const all=index.get(JSON.stringify([p.purchaseKey,metadataTitle(p.title||item.title)]))??[],delivery=p.entitlement??'direct-download';
      const candidates=all.filter(v=>{
        const priorKind=item.automaticKind??item.kind??'book',nextKind=v.item.automaticKind??v.item.kind??'book';
        const compatibleKind=(v.item.kind??'book')===(item.kind??'book')||legacyImport&&(item.manualKind||priorKind==='unclassified'||priorKind==='book'&&nextKind==='comic'||priorKind==='game'&&nextKind==='software');
        const compatibleDelivery=(v.p.entitlement??'direct-download')===delivery||legacyImport&&!p.entitlement&&['game','software'].includes(priorKind);
        return compatibleKind&&compatibleDelivery;
      }),unique=new Map(candidates.filter(v=>nativeHumbleProductId(v.p)||legacyImport&&v.p.entitlementId&&!v.p.entitlementId.startsWith('position-')).map(v=>[v.p.providerItemId,v]));
      let reason='noIdAvailable';if(all.length&&!candidates.length||p.providerItemId&&!(legacyImport&&p.providerItemId.includes(':product:position-'))&&unique.size&&!unique.has(p.providerItemId)||unique.size===1&&productMetadataConflict(item,[...unique.values()][0].item))reason='conflicts';else if(unique.size>1||unique.size===1&&candidates.some(v=>!nativeHumbleProductId(v.p)&&!(legacyImport&&v.p.entitlementId&&!v.p.entitlementId.startsWith('position-'))))reason='ambiguous';else if(unique.size===1&&(!p.providerItemId||legacyImport&&p.providerItemId.includes(':product:position-'))){changed=true;resolvedSource=[...unique.values()][0].item;if(historical)stats.historicalRecovered++;else stats.recovered++;const source=[...unique.values()][0].p,attributed={...p,providerItemId:source.providerItemId,...(legacyImport?{...entitlementFields(source),...entitlementFields(p)}:{})};return item.provenance?.length?attributed:{...backupRecord(attributed,PROVENANCE_FIELDS,'Recovered purchase origin'),...entitlementFields(attributed)};}
      if(!historical){stats[reason]++;details.push({row,origin,title:p.title||item.title,reason,candidateIds:[...unique.keys()].map(id=>id.slice((p.purchaseKey+':product:').length))});}return p;
    });
      if(!changed)return item;const next={...item,provenance:origins};if(origins.length===1&&(!item.providerItemId||legacyImport&&item.providerItemId.includes(':product:position-'))){next.providerItemId=origins[0].providerItemId;if(metadataTitle(item.title)===metadataTitle(origins[0].title||item.title)){let filled=false;for(const [key,value]of Object.entries(bibliographicFields(resolvedSource)))if(next[key]===undefined||next[key]===null||next[key]===''||Array.isArray(next[key])&&!next[key].length){next[key]=value;filled=true;}if(filled&&!historical)stats.metadataEnriched++;}}return next;
    });}
    return {libraryItems:enrich(state.libraryItems,false),historicalLibraryItems:enrich(state.historicalLibraryItems??[],true),stats,details};
  }
  function placeholderOrigin(item, origin) {
    return String(origin.title || item.title || '').normalize('NFKC').trim().toLowerCase() === 'no content'
      && (origin.entitlement ?? item.entitlement) === 'direct-download'
      && !(origin.keyType ?? item.keyType)
      && !(origin.formats ?? item.formats)?.length
      && !origin.downloads?.length && !item.downloads?.length
      && !origin.downloadPlatforms?.length && !item.downloadPlatforms?.length;
  }

  // Humble uses this title for empty delivery slots. Retain the purchase
  // evidence and keep real files and keys, including products of the same name.
  function contentPlaceholder(item) {
    if (!item) return false;
    if (item.namespace !== undefined) {
      return String(item.title ?? '').normalize('NFKC').trim().toLowerCase() === 'no content'
        && item.namespace === 'download_drm_free' && item.downloads === false;
    }
    const origins = item.provenance?.length ? item.provenance : [item];
    return origins.every(origin => placeholderOrigin(item, origin));
  }

  function shareableHumbleItems(items) {
    return items.flatMap(item => {
      const origins = item.provenance?.length ? item.provenance : [item];
      const shareable = origins.filter(origin => !placeholderOrigin(item, origin));
      if (!shareable.length) return [];
      if (shareable.length === origins.length) return [item];
      // The aggregate ID can belong to the removed origin. Only the surviving
      // origins may supply a product ID when evidence was mixed.
      return [{...item, providerItemId:undefined, provenance:shareable}];
    });
  }

  // Synced Humble Library records join the existing purchase-sync snapshot (v1) for the
  // account they are bound to. Imported purchases are unchanged; see companionRecords.
  function nativeShare(scope,items){
    const E=global.HumbleLibraryEntitlements;if(!E?.ENABLED)return null;
    return E.companionRecords({libraryEntitlements:scope.state.libraryEntitlements,accountId:scope.stableId,
      items,historicalItems:shareableHumbleItems(scope.state.historicalLibraryItems??[]),mediaTypeOverrides:scope.state.mediaTypeOverrides??null});
  }
  async function companionAccounts(state){
    const A=global.GalacticPurchaseAdapters,rows=await A.accounts('hb',state),scopes=A.hbScopes(state);
    return rows.map((row,index)=>{const scope=scopes[index],items=shareableHumbleItems(scope.items),native=nativeShare(scope,items);
      const eligibleCount=items.filter(item=>(item.provenance?.length?item.provenance:[item]).some(origin=>origin.purchaseKey)).length;
      if(!native)return {...row,eligibleCount};const shared=native.records.length,withheld=native.unknown+native.video;
      return {...row,count:row.count+shared+withheld,eligibleCount:eligibleCount+shared,unassigned:row.unassigned&&!shared&&!withheld,limitations:withheld?[...row.limitations,withheld+' synced Humble Library items have no media type GL supports yet and are not shared.']:row.limitations};});
  }
  async function companionSnapshot(state,ref){
    const A=global.GalacticPurchaseAdapters,S=global.GalacticPurchaseSnapshot,scope=await A.selected('hb',state,ref);
    const items=shareableHumbleItems(scope.items);
    const filtered=items.length!==scope.items.length||items.some((item,index)=>item!==scope.items[index]);
    // Project only the selected account. Keep the original account reference
    // on the wire, as it also binds the transfer to the full saved evidence.
    const projectedRef=filtered?(await A.descriptor('humble',scope.label,items)).accountRef:ref;
    const projected=await A.snapshot('hb',filtered?{humbleProfileLabel:scope.label,libraryItems:items}:state,projectedRef);
    const data={...projected,accountRef:ref};
    const native=nativeShare(scope,items);
    if(!native||!native.records.length&&!native.unknown&&!native.video)return data;
    const notes=[...(native.unknown?[native.unknown+' synced Humble Library items have unknown media and are not shared. A full Library sync can identify most of them.']:[]),...(native.video?[native.video+' synced Humble Library videos are not shared; GL does not store videos from Humble.']:[]),
      ...(native.represented?[native.represented+' synced Humble Library items are already shared as imported purchases and are not sent twice.']:[])];
    return S.validate({...data,limitations:[...notes,...data.limitations].slice(0,20),records:[...data.records,...native.records]});
  }
  function createSyncStore(area,{onInvalidated=()=>{}}={}) {
    let tail=Promise.resolve();
    // Purchase sync compares revisions to tell whether a saved change landed while it applied another extension's
    // records. Every write made through this store counts.
    let revision=0;const storage=area;area={get:(...a)=>storage.get(...a),set:async(...a)=>{try{return await storage.set(...a);}finally{revision++;}},remove:async(...a)=>{try{return await storage.remove(...a);}finally{revision++;}}};
    const controlKey='hclSyncControl',shareScopeKey='hclEntitlementShareScope';
    const scanFields=['libraryItems','purchaseSummaries','historicalLibraryItems','historicalPurchaseSummaries','lastImport','keyReminders','keyReminderScan','mediaImportVersion','mediaTypeOverrides','rejectedPurchaseItems','mediaImportVersion'];
    async function operate(operation,args){
      // Account changes, restore, clear and legacy scans end both the pending batch and the tab's sync lease.
      const pendingEntitlements=await area.get({hclLibraryEntitlementControl:null,hclLibraryEntitlementLease:null});
      const invalidateEntitlements=pendingEntitlements.hclLibraryEntitlementControl||pendingEntitlements.hclLibraryEntitlementLease?{hclLibraryEntitlementControl:null,hclLibraryEntitlementLease:null}:{};
      if(['entitlementContext','entitlementBegin','entitlementCommit','entitlementAbort','entitlementSync','entitlementOrders','entitlementOrderState','entitlementReminderTargets'].includes(operation)){
        const E=global.HumbleLibraryEntitlements;
        if(!E?.ENABLED)throw Error('Library entitlement collection is not enabled.');
        const current=await area.get(LIBRARY_STATE_DEFAULTS),key='hclLibraryEntitlementControl',leaseKey='hclLibraryEntitlementLease',lease=pendingEntitlements[leaseKey];
        if(operation==='entitlementContext'){
          // A first install has no saved account yet. Give the active (unnamed) account its stable
          // local identity, exactly as account synchronization would; nothing else is written.
          if(!current.humbleAccountId&&globalThis.GalacticPurchaseSync){await GalacticPurchaseSync.migrateAccounts(area,'hb');Object.assign(current,await area.get({humbleAccountId:null,humbleProfileLabel:''}));}
          return {accountId:current.humbleAccountId,profileLabel:current.humbleProfileLabel};
        }
        if(operation==='entitlementBegin'){
          const [options,tabId]=args;
          if(options?.confirmed!==true)throw Error('Confirm the signed-in Humble account before checking Library entitlements.');
          if(options.expectedAccountId!==current.humbleAccountId||options.expectedProfileLabel!==current.humbleProfileLabel)throw Error('The selected saved account changed. Confirm it again before checking Library entitlements.');
          const scope=JSON.parse(E.scopeKey(options.scope));let collection=E.collection(current.libraryEntitlements);
          if(!current.humbleAccountId)throw Error('Select an established saved account before checking Library entitlements.');
          let bound=collection.scopes.filter(s=>s.localAccountId===current.humbleAccountId&&(s.localAccountId!==null||s.profileLabel===current.humbleProfileLabel)),reestablished=null;
          // A scope restored with keyed identities (F-P2-10) is re-established from the signed-in Library.
          // Keys from this installation must match; keys from another installation assume continuity.
          if(bound.length===1&&(E.isPseudonymous(bound[0].principalId)||E.isPseudonymous(bound[0].userId))){
            const owner=collection.scopes.find(s=>E.scopeKey(s)===E.scopeKey(options.scope));
            if(owner&&owner.localAccountId!==current.humbleAccountId)throw Error('This Humble Library belongs to another saved account.');
            const secret=await storedInstallSecret(area),target=bound[0],pairs=[[target.principalId,scope[0]],[target.userId,scope[1]]];
            for(const [keyed,raw]of pairs)if(secret&&E.isPseudonymous(keyed)&&keySecretId(keyed)===secret.secretId&&keyed!==await scopeIdKey(secret,raw))throw Error('This saved account is bound to a different Humble Library. Select the correct saved account first.');
            const map=new Map(pairs.filter(([keyed])=>E.isPseudonymous(keyed)));
            // Re-established in memory only. It is saved together with the admitted check below,
            // so a scan start rejected by any later check leaves account state unchanged.
            collection=E.mapScopeIds(collection,value=>map.get(value));reestablished=collection;
            bound=collection.scopes.filter(s=>s.localAccountId===current.humbleAccountId);
          }
          if(bound.some(s=>E.scopeKey(s)!==E.scopeKey(options.scope)))throw Error('This saved account is bound to a different Humble Library. Select the correct saved account first.');
          const existing=collection.scopes.find(s=>E.scopeKey(s)===E.scopeKey(options.scope));
          if(existing&&existing.localAccountId!==current.humbleAccountId)throw Error('This Humble Library belongs to another saved account.');
          // A key recheck never interrupts a sync or another batch: it waits for the next check instead.
          if(options.revisit===true&&(lease||pendingEntitlements.hclLibraryEntitlementControl&&Date.now()-Date.parse(pendingEntitlements.hclLibraryEntitlementControl.startedAt)<=15*60*1000))throw Error('A Library sync is running in another tab; key rechecks wait for it.');
          const sync=options.sync===undefined?null:E.syncBegin(options.sync,existing?.sync??null,lease);
          const token=global.crypto.randomUUID();
          await area.set({[key]:{token,tabId,principalId:scope[0],userId:scope[1],localAccountId:current.humbleAccountId,profileLabel:current.humbleProfileLabel,startedAt:new Date().toISOString(),...(sync?{sync}:{})},
            ...(options.sync?.claim?{[leaseKey]:{id:sync.lease,syncId:sync.id,tabId}}:{}),...(reestablished?{libraryEntitlements:reestablished}:{})});
          return {token};
        }
        if(operation==='entitlementSync'){
          // Pause/cancel/stop between batches. Only the active account's checkpoint, at the expected revision.
          const [q]=args,collection=E.collection(current.libraryEntitlements),scope=collection.scopes.find(s=>s.localAccountId!==null&&s.localAccountId===current.humbleAccountId&&s.sync?.id===q?.id);
          if(!['paused','cancelled','stopped'].includes(q?.status)||!Number.isSafeInteger(q.revision))throw Error('Invalid Library sync request.');
          if(!scope)return null;
          if(scope.sync.revision!==q.revision)throw Error('Library sync superseded by another tab, account change, clear or restore.');
          if(!['running','paused','stopped'].includes(scope.sync.status)||q.status==='paused'&&scope.sync.status==='stopped')return scope.sync;
          const sync=E.settle(scope.sync,q.status,q.reason,new Date().toISOString());
          const next=E.collection({version:1,scopes:collection.scopes.map(s=>s===scope?{...s,sync}:s)}),pending=(await area.get({[key]:null}))[key];
          await area.set({libraryEntitlements:next,...(lease?.syncId===q.id?{[leaseKey]:null}:{}),...(pending?.sync?.id===q.id?{[key]:null}:{})});return sync;
        }
        if(operation==='entitlementOrders'){
          // Order History lines for the active account's own synced Library, merged by order line. A line absent
          // from a later read is kept; only a line Humble now shows as cancelled or refunded is withdrawn.
          // Observations, checkpoints, imports and other accounts are untouched.
          const [q]=args,collection=E.collection(current.libraryEntitlements),scope=collection.scopes.find(s=>s.localAccountId!==null&&s.localAccountId===current.humbleAccountId);
          if(!scope||!q?.scope||E.scopeKey(scope)!==E.scopeKey(q.scope))throw Error('The saved account changed; Order History dates were not saved.');
          if(!Array.isArray(q.lines)||q.lines.length>5000)throw Error('Invalid Order History batch.');
          const lines={...scope.orders?.lines??{}},known=new Set(Object.keys(lines).map(ref=>ref.slice(0,ref.indexOf(':')))),newOrders=new Set();
          for(const line of q.lines){
            if(typeof line?.ref!=='string')continue;
            if(line.drop===true){delete lines[line.ref];continue;}
            if(typeof line.order==='string'&&!known.has(line.order))newOrders.add(line.order);
            lines[line.ref]={name:line.name,at:line.at??lines[line.ref]?.at??null};
          }
          const newest=[scope.orders?.newest,q.state?.newest].filter(v=>typeof v==='string').sort().at(-1)??null;
          const orders=E.orderHistory({lines,newest,resume:q.state?.resume??null,checkedAt:new Date().toISOString()});
          // Nothing new (same lines, newest order and resume position): no write.
          const same=scope.orders&&JSON.stringify([scope.orders.lines,scope.orders.newest,scope.orders.resume])===JSON.stringify([orders.lines,orders.newest,orders.resume]);
          if(same)return {lines:Object.keys(orders.lines).length,newOrders:0,dated:E.orderDates(scope).size,changed:false};
          const next=E.collection({version:1,scopes:collection.scopes.map(s=>s===scope?{...s,orders}:s)});
          await area.set({libraryEntitlements:next});
          return {lines:Object.keys(orders.lines).length,newOrders:newOrders.size,dated:E.orderDates(next.scopes.find(s=>E.scopeKey(s)===E.scopeKey(scope))).size,changed:true};
        }
        if(operation==='entitlementOrderState'){
          // Read-only: what a purchase-date refresh needs for the active account's synced Library.
          const scope=E.collection(current.libraryEntitlements).scopes.find(s=>s.localAccountId!==null&&s.localAccountId===current.humbleAccountId);
          // Restored keyed identities wait for the next Library check to re-establish them.
          if(!scope||E.isPseudonymous(scope.principalId)||E.isPseudonymous(scope.userId))return null;
          return {scope:{principalId:scope.principalId,userId:scope.userId},state:{newest:scope.orders?.newest??null,resume:scope.orders?.resume??null},dated:E.orderDates(scope).size,lines:Object.keys(scope.orders?.lines??{}).length};
        }
        if(operation==='entitlementReminderTargets'){
          // The next earlier purchases whose keys a Check recent purchases revisits, for the active account's own
          // synced Library only. When each was last offered is kept (hclReminderRevisit, scheduling state only,
          // not backed up) so a purchase that could not be read waits behind the others instead of blocking them.
          const [q]=args,scope=E.collection(current.libraryEntitlements).scopes.find(s=>s.localAccountId!==null&&s.localAccountId===current.humbleAccountId);
          if(!scope||!q?.scope||E.scopeKey(scope)!==E.scopeKey(q.scope)||pendingEntitlements.hclLibraryEntitlementLease)return [];
          const limit=Number.isInteger(q.limit)&&q.limit>=0?Math.min(q.limit,E.REMINDER_PARENTS):E.REMINDER_PARENTS,revisitKey='hclReminderRevisit',saved=(await area.get({[revisitKey]:null}))[revisitKey];
          const attempted=saved?.scope===E.scopeKey(scope)&&saved.attempted&&typeof saved.attempted==='object'?saved.attempted:{};
          const targets=E.reminderTargets(scope,attempted,{limit}),pending=new Set(E.reminderTargets(scope,{},{limit:Infinity,after:0}).map(t=>t.parentId)),at=new Date().toISOString();
          const next=Object.fromEntries(Object.entries(attempted).filter(([id,v])=>pending.has(id)&&typeof v==='string'));
          for(const t of targets)next[t.parentId]=at;
          await area.set({[revisitKey]:{scope:E.scopeKey(scope),attempted:next}});
          return targets;
        }
        const control=(await area.get({[key]:null}))[key];
        const tabId=operation==='entitlementCommit'?args[2]:args[1];
        if(!control||control.token!==args[0]||control.tabId!==tabId||control.localAccountId!==current.humbleAccountId||control.profileLabel!==current.humbleProfileLabel||!Number.isFinite(Date.parse(control.startedAt))||Date.now()-Date.parse(control.startedAt)>15*60*1000)throw Error('Library check superseded by an account change, clear or restore.');
        if(operation==='entitlementAbort'){await area.set({[key]:null});return true;}
        const data=args[1];
        if(E.scopeKey(data?.scope)!==E.scopeKey(control)||!Array.isArray(data.observations)||data.observations.length>E.BATCH_ROWS)throw Error('Invalid Library account or observation batch.');
        const scan=E.scan(data.scan),incoming=new Map();
        if(!scan||scan.verifiedItems!==data.observations.length||scan.checkedAt<control.startedAt||Date.parse(scan.checkedAt)>Date.now()+60000)throw Error('Invalid Library scan admission.');
        for(const raw of data.observations){const row=E.observation(raw),id=E.identity(row);if(E.scopeKey(row.scope)!==E.scopeKey(control)||incoming.has(id)||row.observedAt!==scan.checkedAt)throw Error('Duplicate, stale or foreign Library observation.');incoming.set(id,row);}
        const collection=E.collection(current.libraryEntitlements),previous=collection.scopes.find(s=>E.scopeKey(s)===E.scopeKey(control));
        // A new entitlement records when this sync first saw it; refreshing a saved one keeps its time (or its lack of one).
        const observations=new Map((previous?.observations??[]).map(r=>[E.identity(r),r]));let added=0;
        for(const [id,row]of incoming){const old=observations.get(id);if(old&&Date.parse(old.observedAt)>Date.parse(row.observedAt))throw Error('Stale Library observation.');if(!old)added++;observations.set(id,old?E.refreshObservation(old,row):E.observation({...row,firstObservedAt:row.observedAt}));}
        let sync=previous?.sync??null;
        if(control.sync){
          // The checkpoint advances only in this write, after this tab's lease and the expected revision are re-checked.
          const cp=previous?.sync??null,same=cp?.id===control.sync.id?cp:null;
          if(lease?.id!==control.sync.lease||lease.syncId!==control.sync.id||(control.sync.revision?same?.revision!==control.sync.revision:same))throw Error('Library sync superseded by another tab, account change, clear or restore.');
          sync=E.advance({previous:same,carried:same?null:cp,run:{...control.sync,startedAt:control.startedAt},scan,request:data.sync,added,refreshed:incoming.size-added,observed:[...observations.values()].filter(r=>r.observedAt>=(same?.startedAt??control.startedAt)).length,at:new Date().toISOString()});
        }
        const next=E.collection({version:1,scopes:[...collection.scopes.filter(s=>E.scopeKey(s)!==E.scopeKey(control)),{principalId:control.principalId,userId:control.userId,localAccountId:control.localAccountId,profileLabel:control.profileLabel,observations:[...observations.values()],lastScan:scan,sync,...(previous?.orders?{orders:previous.orders}:{})}]});
        // One atomic write; no legacy arrays, corrections, scan checkpoints or reminders are touched.
        await area.set({libraryEntitlements:next,[key]:null,...(control.sync&&sync.status!=='running'?{[leaseKey]:null}:{})});return {saved:incoming.size,scan,...(control.sync?{sync}:{}),orders:previous?.orders?{newest:previous.orders.newest,resume:previous.orders.resume}:null};
      }
      if(['syncAccounts','begin','selectProfile','renameProfile'].includes(operation))await globalThis.GalacticPurchaseSync?.migrateAccounts(area,'hb');
      if(operation==='syncAccounts'){
      const state=await area.get(LIBRARY_STATE_DEFAULTS),rows=await companionAccounts(state);
      return rows;
    }
    if(['handoffAccounts','handoffSnapshot','handoffImport','handoffInventory','handoffPreview'].includes(operation)){
        const A=globalThis.GalacticPurchaseAdapters,S=globalThis.GalacticPurchaseSnapshot,state=await area.get(LIBRARY_STATE_DEFAULTS);
        if(operation==='handoffAccounts')return companionAccounts(state);
        if(operation==='handoffSnapshot')return companionSnapshot(state,args[0]);
        if(operation==='handoffInventory')return A.hbInventory(state,args[0]);
        const [raw,target]=args,validated=S.validate(raw);if(validated.provider!=='humble')throw Error('Wrong purchase provider.');
        // Records GL received from this extension's Library sync stay in Library storage; they never become imported purchases.
        const data={...validated,records:validated.records.filter(row=>!global.HumbleLibraryEntitlements?.sharedRecord(row.providerItemId))};
        if(operation!=='handoffPreview'&&(await area.get({[controlKey]:null}))[controlKey])throw Error('Wait for the Humble scan to finish before importing saved purchases.');
        let scope;
        if(target?.newLabel){const label=String(target.newLabel).trim();if(!label||label.length>100||A.hbScopes(state).some(value=>value.label===label)||target.expectedActiveLabel!==state.humbleProfileLabel)throw Error('Invalid or stale new account choice.');scope={label,items:[],state:{...LIBRARY_STATE_DEFAULTS,humbleProfileLabel:label,humbleAccountId:global.crypto.randomUUID()},fresh:true};}
        else scope=await A.selected('hb',state,target?.accountRef);
      if(operation==='handoffImport'&&target?.autoSync){const accountId=scope.state.humbleAccountId;await globalThis.GalacticPurchaseSync.assertCommit(area,data.provider,target,accountId);}
        const result=A.hbMerge(scope.items,data.records,Boolean(target?.autoSync));
        if(operation==='handoffPreview'){
          const hi=scope.fresh?await A.inventory({role:'hb',accountRef:'new-account-preview',accountLabel:scope.label,currentCount:0,historicalCount:0,observations:[]}):await A.hbInventory(state,target.accountRef),gi=await A.inventory({role:'gl',accountRef:data.accountRef,accountLabel:data.accountLabel,currentCount:data.records.length,historicalCount:0,observations:data.records.map((r,index)=>({rowRef:'current:'+index,status:'current',title:r.title,mediaType:r.mediaType,purchaseId:r.metadata.purchaseId,providerItemId:r.providerItemId,entitlement:r.metadata.entitlement,bundle:r.metadata.sourceBundle,purchasedAt:r.purchasedAt}))}),comparison=hi?A.reconcileInventories(hi,gi):null;
          return {readOnly:true,sourceRecords:data.records.length,destinationRecords:scope.items.length,...result.stats,...A.previewTitles(scope.items,result.items.slice(scope.items.length)),updateBreakdownKnown:false,enrichment:result.stats.updated,legacyMatchable:comparison?.counts.historicalPurchaseMatches??0,ambiguous:comparison?.counts.ambiguous??result.stats.skipped,conflicts:comparison?.counts.conflicts??0,limitations:[...data.limitations,'Conflicts are diagnostic; preview reports the existing merge rules, which can retain distinct observations rather than correcting their media.']};
        }
        const purchaseCounts=new Map();for(const row of data.records)purchaseCounts.set(row.metadata.purchaseId,(purchaseCounts.get(row.metadata.purchaseId)??0)+1);const purchases=new Map((scope.state.purchaseSummaries??[]).map(p=>[p.purchaseKey,p]));for(const row of data.records)if(!purchases.has(row.metadata.purchaseId))purchases.set(row.metadata.purchaseId,{purchaseKey:row.metadata.purchaseId,sourceBundle:row.metadata.sourceBundle??'',purchasedAt:row.purchasedAt,itemCount:purchaseCounts.get(row.metadata.purchaseId)});
        const next={...scope.state,libraryItems:result.items,purchaseSummaries:[...purchases.values()],profileArchives:[]};
        const clean=restoreBackupState(createLibraryBackup(next));
        if(!result.stats.added&&!result.stats.updated&&!scope.fresh&&clean.purchaseSummaries.length===(scope.state.purchaseSummaries??[]).length)return result.stats;
        if(scope.label===state.humbleProfileLabel||!state.humbleProfileLabel&&!state.libraryItems.length)await area.set({libraryItems:clean.libraryItems,purchaseSummaries:clean.purchaseSummaries,humbleProfileLabel:scope.label,humbleAccountId:scope.state.humbleAccountId,[shareScopeKey]:null});
        else {const archives=state.profileArchives.filter(p=>p.profileLabel!==scope.label);archives.push({profileLabel:scope.label,backup:createLibraryBackup({...next,profileArchives:[]})});if(archives.length>100)throw Error('Too many saved accounts.');await area.set({profileArchives:archives,[shareScopeKey]:null});}
        return result.stats;
      }
      if(operation==='profiles'){
        const state=await area.get(LIBRARY_STATE_DEFAULTS),unique=new Map(state.profileArchives.map(entry=>[entry.profileLabel,entry]));
        if(state.humbleProfileLabel)unique.delete(state.humbleProfileLabel);
        return {activeLabel:state.humbleProfileLabel,profiles:[...(state.humbleProfileLabel||state.humbleAccountId||state.libraryItems.length?[{label:state.humbleProfileLabel,active:true,itemCount:state.libraryItems.length}]:[]),...[...unique.values()].map(entry=>({label:entry.profileLabel,active:false,itemCount:entry.backup.items.length}))]};
      }
      if(operation==='selectProfile'||operation==='renameProfile'){
        const [options]=args,state=await area.get(LIBRARY_STATE_DEFAULTS),label=String(options.profileLabel??'').trim();
        if(options.confirmed!==true)throw new Error('Confirm the selected account before continuing.');
        if(options.expectedActiveLabel!==state.humbleProfileLabel)throw new Error('The active account changed. Review the saved accounts and try again.');
        const selected=label===state.humbleProfileLabel&&label?null:[...state.profileArchives].reverse().find(entry=>entry.profileLabel===label);
        if(!label&&operation!=='renameProfile'||label!==state.humbleProfileLabel&&!selected)throw new Error('This saved account is unavailable. Refresh the account list.');
        if(operation==='renameProfile'){
          const next=String(options.newLabel??'').trim();
          if(!next||next.length>100)throw new Error('Enter an account nickname of 1 to 100 characters.');
          if(next===label)return true;
          if(next===state.humbleProfileLabel||state.profileArchives.some(entry=>entry.profileLabel===next))throw new Error('That account nickname is already in use.');
          const archives=state.profileArchives.map(entry=>entry.profileLabel===label?{profileLabel:next,backup:{...entry.backup,profileLabel:next}}:entry);
          await area.set({profileArchives:archives,...(label===state.humbleProfileLabel?{humbleProfileLabel:next}:{}),hclPurchaseFocus:null,[controlKey]:null,...invalidateEntitlements,[shareScopeKey]:null});return true;
        }
        if(label===state.humbleProfileLabel)return true;
        if(!state.humbleProfileLabel&&state.libraryItems.length)throw new Error('Name the current account in Saved accounts before switching. Your purchases were kept.');
        const snapshot=restoreBackupState({...selected.backup,profileArchives:[]});
        if(snapshot.humbleProfileLabel&&snapshot.humbleProfileLabel!==label)throw new Error('Saved account identity is inconsistent. Restore a valid backup first.');
        const archives=state.profileArchives.filter(entry=>entry.profileLabel!==label&&entry.profileLabel!==state.humbleProfileLabel);
        if(state.humbleProfileLabel)archives.push({profileLabel:state.humbleProfileLabel,backup:createLibraryBackup({...state,profileArchives:[]})});
        if(archives.length>100)throw new Error('Too many saved accounts. Export a backup first.');
        await area.set({...snapshot,humbleProfileLabel:label,profileArchives:archives,hclPurchaseFocus:null,[controlKey]:null,...invalidateEntitlements,[shareScopeKey]:null});return true;
      }
      if(operation==='begin'){
        const [options,tabId]=args;const state=await area.get(LIBRARY_STATE_DEFAULTS);let profileLabel=String(options.profileLabel??'').trim();
        const reuse=options.reuseAccount===true&&options.accountId===state.humbleAccountId&&!options.switchProfile;
        if(options.reuseAccount&&!reuse)throw Error('The selected saved account changed. Start the update again.');
        if(reuse){if(profileLabel&&profileLabel!==state.humbleProfileLabel)throw Error('Use Change account to select another account; use Rename in Saved accounts to change its name.');profileLabel=state.humbleProfileLabel||'Default account';}
        if(!profileLabel&&options.confirmed&&options.switchProfile){let n=state.profileArchives.length+2;do{profileLabel='Account '+n++;}while(profileLabel===state.humbleProfileLabel||state.profileArchives.some(a=>a.profileLabel===profileLabel));}
        if((!options.confirmed&&!reuse)||!profileLabel||profileLabel.length>100)throw new Error('Choose the saved account to update.');
        const changing=Boolean(state.humbleProfileLabel)&&state.humbleProfileLabel!==profileLabel;
        if(changing&&state.profileArchives.some(entry=>entry.profileLabel===profileLabel))throw new Error('This account is already saved. Use saved account before importing.');
        if(changing&&(!options.fullRescan||!options.switchProfile))throw new Error('Choose Rescan all purchases and explicitly select Save a new account.');
        const forceFull=changing||(!state.humbleProfileLabel&&!state.libraryItems.length&&!state.purchaseSummaries.length);const token=global.crypto.randomUUID();
        await area.set({...invalidateEntitlements,[controlKey]:{token,tabId,profileLabel,changing,forceFull,fullRescan:options.fullRescan===true}});
        const baseline=changing?{...LIBRARY_STATE_DEFAULTS,libraryItems:state.libraryItems.filter(item=>item.source!=='humble'),customCollectionMappings:state.customCollectionMappings}:state;
        return {token,forceFull,state:baseline};
      }
      if(operation==='abort'){
        const [token,tabId]=args,stored=await area.get({[controlKey]:null}),control=stored[controlKey];
        if(!control||control.token!==token||control.tabId!==tabId)return false;
        await area.set({[controlKey]:null,...invalidateEntitlements});return true;
      }
      if(operation==='commit'){
        const [token,updates,tabId]=args;const stored=await area.get({[controlKey]:null});const control=stored[controlKey];
        if(!control||control.token!==token||control.tabId!==tabId)throw new Error('Scan superseded by another scan, clear, or restore. Start a fresh scan.');
        const current=await area.get(LIBRARY_STATE_DEFAULTS);
        if((control.changing||control.forceFull)&&updates.lastImport?.reconciled!==true){
          // Profile consent was checked at begin. A bounded partial Full may
          // establish that profile, but cannot acquire absence/removal authority.
          const successful=updates.successfulPurchaseKeys,failed=updates.lastImport?.failedPurchaseKeys;
          const verified=new Set(Array.isArray(successful)?successful:[]);
          const summaries=new Set((updates.purchaseSummaries??[]).filter(p=>p.importVersion===CURRENT_IMPORT_VERSION).map(p=>p.purchaseKey));
          const validKey=key=>typeof key==='string'&&key.length>0;
          if(updates.lastImport?.fullRescan!==true||!Array.isArray(successful)||!successful.length||!successful.every(validKey)||new Set(successful).size!==successful.length
            ||!Array.isArray(failed)||!failed.length||!failed.every(validKey)||new Set(failed).size!==failed.length||failed.some(key=>verified.has(key))
            ||updates.lastImport.scannedPurchases!==successful.length+failed.length
            ||successful.some(key=>!summaries.has(key)))throw new Error('This profile requires a complete successful rescan or validated partial purchases; the prior library was retained.');
        }
        if((control.fullRescan||control.forceFull)&&updates.lastImport?.reconciled!==true){
          // Switching starts from the explicitly selected new profile's baseline;
          // the prior profile is archived atomically below, never merged into it.
          const baseline=control.changing?{...LIBRARY_STATE_DEFAULTS,libraryItems:current.libraryItems.filter(item=>item.source!=='humble')}:current;
          const failed=updates.lastImport?.failedPurchaseKeys;
          const identities=items=>new Set(items.flatMap(item=>{const origins=item.provenance?.length?item.provenance:[item];return origins.map(origin=>JSON.stringify([catalogItemKey(item),origin.purchaseKey??'',origin.entitlementId??'']));}));
          const incoming=identities(Array.isArray(updates.libraryItems)?updates.libraryItems:[]);
          const purchases=new Set((updates.purchaseSummaries??[]).map(item=>item.purchaseKey));
          const history=identities(updates.historicalLibraryItems??current.historicalLibraryItems);
          const historicalPurchases=new Set((updates.historicalPurchaseSummaries??current.historicalPurchaseSummaries).map(item=>item.purchaseKey));
          if(!Array.isArray(failed)||!failed.length||[...identities(baseline.libraryItems)].some(ref=>!incoming.has(ref))||baseline.purchaseSummaries.some(item=>!purchases.has(item.purchaseKey))||[...identities(baseline.historicalLibraryItems)].some(ref=>!history.has(ref))||baseline.historicalPurchaseSummaries.some(item=>!historicalPurchases.has(item.purchaseKey)))throw new Error('Incomplete full scan cannot remove existing purchase evidence; prior library retained.');
        }
        const clean=Object.fromEntries(scanFields.filter(key=>Object.hasOwn(updates,key)).map(key=>[key,updates[key]]));
        if(control.changing){
          const archived={profileLabel:current.humbleProfileLabel,backup:createLibraryBackup({...current,profileArchives:[]})};
          clean.profileArchives=[...current.profileArchives.filter(entry=>entry.profileLabel!==archived.profileLabel),archived];
          if(clean.profileArchives.length>100)throw new Error('Too many archived profiles; export a backup first.');
        }
        clean.humbleProfileLabel=control.profileLabel;clean.humbleAccountId=control.changing?global.crypto.randomUUID():current.humbleAccountId;
        const checked=restoreBackupState(createLibraryBackup({...LIBRARY_STATE_DEFAULTS,...clean,profileArchives:[]}));for(const field of scanFields)if(Object.hasOwn(clean,field))clean[field]=checked[field];
        const sharing=await area.get({[shareScopeKey]:null});
        try {
          await area.set({...clean,[controlKey]:null,...invalidateEntitlements,[shareScopeKey]:control.changing?null:sharing[shareScopeKey]?{...sharing[shareScopeKey],revisionRef:global.crypto.randomUUID()}:null});
          return true;
        } catch (error) {
          try { await area.set({[controlKey]:null,...invalidateEntitlements}); } catch (_) {}
          if (/quota/iu.test(String(error?.message ?? '')) || /kQuotaBytes/iu.test(String(error?.message ?? ''))) {
            const bytes = typeof Buffer !== 'undefined' ? Buffer.byteLength(JSON.stringify(clean)) : JSON.stringify(clean).length;
            const mb = (bytes / 1024 / 1024).toFixed(2);
            throw new Error(`Storage quota exceeded while saving library (${mb} MB). Your existing library and manual corrections were preserved. Try exporting a backup or clearing unused archived accounts.`);
          }
          throw error;
        }
      }
      if(operation==='restore'){
        // Adds a full backup to the saved library (mergeRestoredLibrary). Replace remains for manual title lists.
        const [backup]=args;
        const current=await area.get({...LIBRARY_STATE_DEFAULTS,humbleKeyReviews:{},wishlistItems:[]});
        const restored=await rebindKeyedScopes(restoreBackupState(backup),current,area);
        const merged=mergeRestoredLibrary(current,restored),replacement=globalThis.GalacticPurchaseSync?await GalacticPurchaseSync.restoredAccounts('hb',merged):merged;
        const retirement=await globalThis.GalacticPurchaseSync?.restorationPatch(area,{humble:[replacement.humbleAccountId,...replacement.profileArchives.map(a=>a.backup.accountId)]});
        // Newer review decisions win, so an older backup cannot undo a later dismissal, snooze or restore.
        const reviews=new Map(Object.entries(checkedKeyReviews(current.humbleKeyReviews)));
        for(const [ref,review] of Object.entries(restored.humbleKeyReviews??{})){const existing=reviews.get(ref);if(!existing||Date.parse(review.updatedAt)>Date.parse(existing.updatedAt))reviews.set(ref,review);}
        const wishlistItems=backup.wishlistItems===undefined?normalizeWishlist(current.wishlistItems):mergeWishlists(current.wishlistItems,backup.wishlistItems);
        await area.set({galacticPurchaseAccountIds:{},galacticPurchaseSync:{},...retirement?.patch,...replacement,humbleKeyReviews:checkedKeyReviews(Object.fromEntries(reviews)),wishlistItems,hclPurchaseFocus:null,[controlKey]:null,...invalidateEntitlements,[shareScopeKey]:null});Promise.resolve().then(()=>onInvalidated(retirement?.retired??[])).catch(()=>{});
        return {items:replacement.libraryItems.length,purchases:replacement.purchaseSummaries.length,reminders:replacement.keyReminders.length,wishes:wishlistItems.length,accounts:1+replacement.profileArchives.length};
      }
      if(operation==='replace'){
        const parsed=await rebindKeyedScopes(restoreBackupState(createLibraryBackup(args[0])),await area.get({libraryEntitlements:LIBRARY_STATE_DEFAULTS.libraryEntitlements,profileArchives:[]}),area),replacement=globalThis.GalacticPurchaseSync?await GalacticPurchaseSync.restoredAccounts('hb',parsed):parsed;const retirement=await globalThis.GalacticPurchaseSync?.restorationPatch(area,{humble:[replacement.humbleAccountId,...replacement.profileArchives.map(a=>a.backup.accountId)]});
        if (Object.hasOwn(replacement, 'humbleKeyReviews')) {
          const {humbleKeyReviews: current} = await area.get({humbleKeyReviews: {}});
          const reviews = new Map(Object.entries(checkedKeyReviews(current)));
          for (const [ref, review] of Object.entries(replacement.humbleKeyReviews)) {
            const existing = reviews.get(ref);
            if (!existing || Date.parse(review.updatedAt) > Date.parse(existing.updatedAt)) reviews.set(ref, review);
          }
          replacement.humbleKeyReviews = checkedKeyReviews(Object.fromEntries(reviews));
        }
        await area.set({galacticPurchaseAccountIds:{},galacticPurchaseSync:{},...retirement?.patch,...replacement,hclPurchaseFocus:null,[controlKey]:null,...invalidateEntitlements,[shareScopeKey]:null});Promise.resolve().then(()=>onInvalidated(retirement?.retired??[])).catch(()=>{});return true;
      }
      if(operation==='shareSnapshot'){
        const [profileLabel,accountId]=args;const state=await area.get(LIBRARY_STATE_DEFAULTS);if((!profileLabel&&(!accountId||accountId!==state.humbleAccountId))||state.humbleProfileLabel!==profileLabel||accountId&&accountId!==state.humbleAccountId)throw new Error('The active Humble profile changed. Refresh before sharing.');
        const stored=await area.get({[shareScopeKey]:null,hclEntitlementShareSalts:{}});let scope=stored[shareScopeKey];
        if(!scope||scope.profileLabel!==profileLabel||scope.accountId&&scope.accountId!==state.humbleAccountId){const salt=stored.hclEntitlementShareSalts[state.humbleAccountId]??global.crypto.randomUUID();scope={profileLabel,accountId:state.humbleAccountId,salt,revisionRef:global.crypto.randomUUID()};}
        if(JSON.stringify(scope)!==JSON.stringify(stored[shareScopeKey])||stored.hclEntitlementShareSalts[state.humbleAccountId]!==scope.salt)await area.set({[shareScopeKey]:scope,hclEntitlementShareSalts:{...stored.hclEntitlementShareSalts,[state.humbleAccountId]:scope.salt}});
        return {state,scope};
      }
      if(operation==='verifyShareSnapshot'){
        const [scope,targetId]=args,stored=await area.get({[shareScopeKey]:null,galacticLibraryExtensionId:'',humbleAccountId:null});const active=stored[shareScopeKey];
        if(!active||active.salt!==scope.salt||active.revisionRef!==scope.revisionRef||active.profileLabel!==scope.profileLabel||scope.accountId&&stored.humbleAccountId!==scope.accountId||resolveGalacticId(stored.galacticLibraryExtensionId)!==targetId)throw new Error('Library or GL link changed while sharing. Refresh and send again.');return true;
      }
      if (operation === 'setMediaOverride') {
        const [targetItem, targetKind] = args;
        if (!LIBRARY_ITEM_KINDS.has(targetKind)) throw new Error('Unsupported media type override.');
        const state = await area.get(LIBRARY_STATE_DEFAULTS);
        const overrideKey = mediaOverrideKey(targetItem);
        if (!overrideKey) throw new Error('Cannot determine media override key.');
        const overrides = { ...(state.mediaTypeOverrides ?? {}), [overrideKey]: targetKind };
        const matchItem = it => (it.providerItemId && targetItem.providerItemId && it.providerItemId === targetItem.providerItemId)
          || (it.purchaseKey === targetItem.purchaseKey && titleKey(it.title) === titleKey(targetItem.title))
          || (titleKey(it.title) === titleKey(targetItem.title) && (!it.purchaseKey || it.purchaseKey === targetItem.purchaseKey));
        const updateItem = it => {
          if (!matchItem(it)) return it;
          const automaticKind = it.automaticKind || it.kind || 'unclassified';
          return { ...it, kind: targetKind, automaticKind, manualKind: targetKind };
        };
        const libraryItems = (state.libraryItems ?? []).map(updateItem);
        const historicalLibraryItems = (state.historicalLibraryItems ?? []).map(updateItem);
        await area.set({ mediaTypeOverrides: overrides, libraryItems, historicalLibraryItems });
        return true;
      }
      if (operation === 'setNativeMediaOverride') {
        // Media corrections for Library sync entitlements of the active account. Each correction is
        // keyed by one entitlement, so it survives syncs and never reaches another title with the same name.
        const [refs, targetKind] = args, E = global.HumbleLibraryEntitlements;
        if (!E?.ENABLED) throw new Error('Library entitlement collection is not enabled.');
        if (targetKind !== null && !LIBRARY_ITEM_KINDS.has(targetKind)) throw new Error('Unsupported media type override.');
        if (!Array.isArray(refs) || !refs.length || refs.length > 1000) throw new Error('Choose the Library items to correct.');
        const state = await area.get(LIBRARY_STATE_DEFAULTS);
        const scope = E.collection(state.libraryEntitlements).scopes.find(s => state.humbleAccountId && s.localAccountId === state.humbleAccountId);
        const known = new Set((scope?.observations ?? []).map(E.nativeMediaKey));
        const keys = refs.map(ref => E.nativeMediaKey({ namespace: ref?.namespace, nativeId: ref?.nativeId }));
        if (keys.some(key => !known.has(key))) throw new Error('This Library item changed. Refresh the library and try again.');
        const overrides = { ...(state.mediaTypeOverrides ?? {}) };
        for (const key of keys) { if (targetKind === null) delete overrides[key]; else overrides[key] = targetKind; }
        await area.set({ mediaTypeOverrides: overrides });
        return true;
      }
      if (operation === 'resetMediaOverride') {
        const [targetItem] = args;
        const state = await area.get(LIBRARY_STATE_DEFAULTS);
        const overrideKey = mediaOverrideKey(targetItem);
        const overrides = { ...(state.mediaTypeOverrides ?? {}) };
        if (overrideKey) delete overrides[overrideKey];
        if (targetItem.providerItemId) delete overrides[targetItem.providerItemId];
        const matchItem = it => (it.providerItemId && targetItem.providerItemId && it.providerItemId === targetItem.providerItemId)
          || (it.purchaseKey === targetItem.purchaseKey && titleKey(it.title) === titleKey(targetItem.title))
          || (titleKey(it.title) === titleKey(targetItem.title) && (!it.purchaseKey || it.purchaseKey === targetItem.purchaseKey));
        const resetItem = it => {
          if (!matchItem(it)) return it;
          const automaticKind = it.automaticKind || 'unclassified';
          const { manualKind, ...rest } = it;
          return { ...rest, kind: automaticKind, automaticKind };
        };
        const libraryItems = (state.libraryItems ?? []).map(resetItem);
        const historicalLibraryItems = (state.historicalLibraryItems ?? []).map(resetItem);
        await area.set({ mediaTypeOverrides: overrides, libraryItems, historicalLibraryItems });
        return true;
      }
      if (operation === 'recoverRejectedItem') {
        const [rejectedRecord, targetKind] = args;
        if (!LIBRARY_ITEM_KINDS.has(targetKind)) throw new Error('Unsupported media type.');
        const state = await area.get(LIBRARY_STATE_DEFAULTS);
        const rejected = (state.rejectedPurchaseItems ?? []).filter(r => !(r.purchaseKey === rejectedRecord.purchaseKey && (r.title === rejectedRecord.title || (r.providerItemId && r.providerItemId === rejectedRecord.providerItemId))));
        const newItem = {
          title: rejectedRecord.title,
          kind: targetKind,
          automaticKind: 'unclassified',
          manualKind: targetKind,
          source: 'humble',
          sourceBundle: rejectedRecord.sourceBundle ?? '',
          purchaseKey: rejectedRecord.purchaseKey,
          purchasedAt: rejectedRecord.purchasedAt ?? null,
          providerItemId: rejectedRecord.providerItemId ?? `${rejectedRecord.purchaseKey}:product:recovered`,
          entitlement: rejectedRecord.entitlement ?? 'direct-download',
          ...(rejectedRecord.delivery ? { delivery: rejectedRecord.delivery } : {}),
          ...(rejectedRecord.streaming ? { streaming: true } : {}),
          ...(Array.isArray(rejectedRecord.formats) && rejectedRecord.formats.length ? { formats: rejectedRecord.formats } : {}),
          provenance: [{
            title: rejectedRecord.title,
            sourceBundle: rejectedRecord.sourceBundle ?? '',
            purchaseKey: rejectedRecord.purchaseKey,
            purchasedAt: rejectedRecord.purchasedAt ?? null,
            providerItemId: rejectedRecord.providerItemId ?? `${rejectedRecord.purchaseKey}:product:recovered`,
            entitlement: rejectedRecord.entitlement ?? 'direct-download',
            ...(rejectedRecord.delivery ? { delivery: rejectedRecord.delivery } : {}),
            ...(rejectedRecord.streaming ? { streaming: true } : {}),
            ...(Array.isArray(rejectedRecord.formats) && rejectedRecord.formats.length ? { formats: rejectedRecord.formats } : {})
          }]
        };
        const overrideKey = mediaOverrideKey(newItem);
        const overrides = { ...(state.mediaTypeOverrides ?? {}), [overrideKey]: targetKind };
        const libraryItems = [...(state.libraryItems ?? []), newItem];
        await area.set({ rejectedPurchaseItems: rejected, libraryItems, mediaTypeOverrides: overrides });
        return true;
      }
      if (operation === 'dismissRejectedItem') {
        const [rejectedRecord] = args;
        const state = await area.get(LIBRARY_STATE_DEFAULTS);
        let rejected;
        if (!rejectedRecord) {
          rejected = [];
        } else {
          rejected = (state.rejectedPurchaseItems ?? []).filter(r =>
            !(r.purchaseKey === rejectedRecord.purchaseKey && (r.title === rejectedRecord.title || (r.providerItemId && r.providerItemId === rejectedRecord.providerItemId)))
          );
        }
        await area.set({ rejectedPurchaseItems: rejected });
        return true;
      }
      if(operation==='patch'){
        const updates=args[0];const allowed=['customCollectionMappings','showDiagnostics','openDirectPurchaseLinks','galacticLibraryExtensionId','catalogueFilters','showNewItemsOnly','hclPurchaseFocus','bundleSummaryPreferences','galacticHamsterAppearance','mediaTypeOverrides','rejectedPurchaseItems','humbleKeyReviews'];
        if(!updates||Object.keys(updates).some(key=>!allowed.includes(key)))throw new Error('Unsupported state patch.');
        if(Object.hasOwn(updates,'humbleKeyReviews')) {
          const scope = args[1];
          if (scope) {
            const current = await area.get({humbleAccountId:null, humbleProfileLabel:'', humbleKeyReviews:{}});
            if (current.humbleAccountId !== scope.accountId || current.humbleProfileLabel !== scope.label) throw new Error('The saved account changed. Refresh the reminders.');
            updates.humbleKeyReviews = {...current.humbleKeyReviews, ...checkedKeyReviews(updates.humbleKeyReviews)};
          }
          updates.humbleKeyReviews = checkedKeyReviews(updates.humbleKeyReviews);
        }
        if(Object.hasOwn(updates,'galacticHamsterAppearance'))globalThis.GalacticHamsterTheme.validatePreferences(updates.galacticHamsterAppearance);
        if(Object.hasOwn(updates,'bundleSummaryPreferences')){normalizeSummaryPreferences(updates.bundleSummaryPreferences,true);const current=await area.get({bundleSummaryPreferences:{}});updates.bundleSummaryPreferences=normalizeSummaryPreferences({...normalizeSummaryPreferences(current.bundleSummaryPreferences),...updates.bundleSummaryPreferences},true);}
        await area.set(updates);return true;
      }
      if(operation==='wishlist'){
        const [action,items]=args;const stored=await area.get({wishlistItems:[]});const current=normalizeWishlist(stored.wishlistItems);
        const next=action==='remove'?current.filter(item=>catalogItemKey(item)!==items):action==='replace'?normalizeWishlist(items):normalizeWishlist([...current,...items]);
        await area.set({wishlistItems:next});return next;
      }
      if(operation==='remove'){
        const keys=args[0];if(!Array.isArray(keys))throw new Error('Invalid removal.');
        const clear=keys.includes('libraryItems');
        if(!clear&&keys.some(key=>!['hclPurchaseFocus','galacticLibraryExtensionId'].includes(key)))throw new Error('Unsupported removal.');
        const retirement=clear?await globalThis.GalacticPurchaseSync?.retirementPatch(area):null;
        await area.remove(clear?['galacticPurchaseAccountIds','galacticPurchaseSync',...Object.keys(LIBRARY_STATE_DEFAULTS),'humbleKeyReviews','hclPurchaseFocus',controlKey,shareScopeKey,'hclLibraryEntitlementControl','hclLibraryEntitlementLease','hclReminderRevisit']:keys);Promise.resolve().then(()=>onInvalidated(retirement?.retired??[])).catch(()=>{});return true;
      }
      throw new Error('Unsupported library operation.');
    }
    return {execute(operation,args=[]){const copied=JSON.parse(JSON.stringify(args));const task=tail.then(async()=>{const before=revision,value=await operate(operation,copied);return operation==='handoffImport'&&value&&typeof value==='object'&&!Array.isArray(value)?{...value,revisionBefore:before,revision}:value;});tail=task.catch(()=>{});return task;},revision:()=>revision};
  }
  async function storageRequest(operation,...args){
    // Humble navigates client-side, and browsers report a content script's sender URL as the address the
    // document was loaded at. The worker scopes page-specific operations by this current route instead.
    const page=globalThis.location?.origin==='https://www.humblebundle.com'?globalThis.location.pathname:undefined;
    const response=await chrome.runtime.sendMessage({type:'HCL_STORE',operation,args,...(page===undefined?{}:{page})});
    if(!response?.ok)throw new Error(response?.error??'Library storage is unavailable. Reload the extension and page.');
    return response.result;
  }
  const storageSet=updates=>storageRequest(Object.hasOwn(updates,'libraryItems')?'replace':'patch',updates);
  const storageRemove=keys=>storageRequest('remove',Array.isArray(keys)?keys:[keys]);

  // The calendar day (YYYY-MM-DD) shown for a purchase date, the same in Humble Library and Fanatical Library.
  // A date-only value is that day. A value saved as exactly midnight UTC carries no time of day (a date-only
  // source normalised when saved), so it is that UTC date. Any other timestamp is its day in this browser's
  // time zone. Saved values are never changed.
  function calendarDay(value) {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
    const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(time)) return '';
    const d = new Date(time);
    if (time % 86400000 === 0) return d.toISOString().slice(0, 10);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  global.HumbleComicLibrary = {
    calendarDay,
    CURRENT_IMPORT_VERSION,
    normalizeSummaryPreferences, validKeyReview, createSyncStore, storageRequest, storageSet, storageRemove, nativeHumbleProductId, enrichMissingProductIds, contentPlaceholder,
    COMPANION_IDENTITIES, companionBrowser, builtinGalacticId, resolveGalacticId, galacticAvailability, galacticPermissionDenied, trustedGalacticSender, companionTargetProblem, testGalacticLink, loadCentralReminders, normalizeTitle, presentationTitle, possibleTitleRelation, candidateTitleKeys, titleKey, normalizeLibraryImportItem, uniqueStrings, isExtensionId, catalogItemKey, normalizeWishlist, entitlementFields,
    createTitleCatalog, createTitleCatalogCsv, LIBRARY_STATE_DEFAULTS, createLibraryBackup, exportLibraryBackup, restoreBackupState, mergeRestoredLibrary, manualTitleImportState, mediaOverrideKey, LIBRARY_ITEM_KINDS, isComicItem,
    text, names, validIsbn, bibliographicFields
  };
}(globalThis));

/* Identical account picker in both companions; all changes use the serialized writer. */
(function(global){
  function mount(host,{request,keys,onActiveChange=()=>{}}){
    if(!host?.ownerDocument)return {refresh:async()=>{}};
    const details=document.createElement('details');details.className='account-manager';
    details.innerHTML='<summary>Saved accounts</summary><p>Use a saved account to restore its library and scan history. Sign in to that website account separately; this selector does not change your login. Only the active account is used for ownership checks.</p><label>Saved account <select data-account-list></select></label><label><input type="checkbox" data-account-confirm> The website is signed in to the selected account</label><div class="account-actions"><button type="button" data-account-use>Use saved account</button></div><label>New nickname for selected account <input data-account-name maxlength="100" placeholder="e.g. personal"></label><div class="account-actions"><button type="button" data-account-rename>Rename account</button></div><p>Renaming changes only this local name. Each saved account is linked to one Humble account by its first Library sync, and a sync never mixes two Humble accounts; switch saved accounts here before syncing a different Humble account.</p><p data-account-status role="status" aria-live="polite"></p>';
    host.append(details);
    const list=details.querySelector('[data-account-list]'),confirmed=details.querySelector('[data-account-confirm]'),name=details.querySelector('[data-account-name]'),use=details.querySelector('[data-account-use]'),rename=details.querySelector('[data-account-rename]'),status=details.querySelector('[data-account-status]');
    let data={activeLabel:'',profiles:[]},active,revision=0,busy=false;
    const controls=()=>{list.disabled=confirmed.disabled=name.disabled=busy||!data.profiles.length;use.disabled=busy||!list.value||list.value===data.activeLabel;rename.disabled=busy||!data.profiles.some(profile=>profile.label===list.value);};
    async function refresh(){
      const generation=++revision;
      try{
        const next=await request('profiles');if(generation!==revision)return;
        const previous=active,selected=list.value;data=next;active=next.activeLabel;
        list.replaceChildren(...next.profiles.map(profile=>{const option=document.createElement('option');option.value=profile.label;option.textContent=(profile.label||'Default account')+(profile.active?' (active)':'')+' - '+profile.itemCount+' items';return option;}));
        list.value=previous===active&&next.profiles.some(profile=>profile.label===selected)?selected:active||next.profiles[0]?.label||'';
        if(previous!==active||name.value===''){name.value=list.value;confirmed.checked=false;}
        details.querySelector('summary').textContent='Saved accounts ('+next.profiles.length+')'+(data.profiles.some(profile=>profile.active)?' - active: '+(active||'Default account'):' - no saved account');
        controls();if(previous!==active)onActiveChange(active,previous);
      }catch(error){if(generation===revision)status.textContent='Could not load saved accounts: '+error.message;}
    }
    list.addEventListener('change',()=>{confirmed.checked=false;name.value=list.value;controls();});
    use.addEventListener('click',async()=>{
      if(!confirmed.checked){status.textContent='Confirm the website is signed in to the selected account first.';return;}
      const label=list.value;busy=true;controls();
      try{await request('selectProfile',{profileLabel:label,expectedActiveLabel:data.activeLabel,confirmed:true});await refresh();confirmed.checked=false;status.textContent='Using '+label+'. Its saved library is active; Check recent purchases in your Humble Library picks up new orders without a full sync.';}
      catch(error){status.textContent=error.message;await refresh();}finally{busy=false;controls();}
    });
    rename.addEventListener('click',async()=>{
      const label=list.value,next=name.value.trim();busy=true;controls();
      try{await request('renameProfile',{profileLabel:label,newLabel:next,expectedActiveLabel:data.activeLabel,confirmed:true});await refresh();list.value=next;name.value=next;confirmed.checked=false;status.textContent='Renamed '+(label||'Default account')+' to '+next+'. Purchases and scan history were kept; no scan was started.';}
      catch(error){status.textContent=error.message;await refresh();}finally{busy=false;controls();}
    });
    chrome.storage.onChanged?.addListener((changes,area)=>{if(area==='local'&&keys.some(key=>changes[key]))refresh();});
    refresh();return {refresh};
  }
  global.LibraryAccountProfiles={mount};
}(globalThis));

// BEGIN SHARED NATURAL TITLE SORT
// Presentation only: never use these keys for product or issue identity.
(function(global){
  'use strict';
  const collator=new Intl.Collator('en',{numeric:true,sensitivity:'base'});
  const small=['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
  const ordinal=['zeroth','first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth','eleventh','twelfth','thirteenth','fourteenth','fifteenth','sixteenth','seventeenth','eighteenth','nineteenth'];
  const tens=['twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
  const tensOrdinal=['twentieth','thirtieth','fortieth','fiftieth','sixtieth','seventieth','eightieth','ninetieth'];
  const atom=word=>{const a=small.indexOf(word),b=ordinal.indexOf(word),c=tens.indexOf(word),d=tensOrdinal.indexOf(word);return a>=0?a:b>=0?b:c>=0?(c+2)*10:d>=0?(d+2)*10:null;};
  function written(words){
    if(!words.length)return null;
    if(words.length===1)return atom(words[0]);
    if(words.length===2&&tens.includes(words[0])){const last=atom(words[1]);return last>0&&last<10?atom(words[0])+last:null;}
    if(words.length>=2&&small.indexOf(words[0])>0&&small.indexOf(words[0])<10&&['hundred','hundredth'].includes(words[1])){
      if(words[1]==='hundredth'&&words.length>2)return null;
      let rest=words.slice(2);if(rest[0]==='and')rest=rest.slice(1);
      const tail=rest.length?written(rest):0;return tail!==null&&tail<100?atom(words[0])*100+tail:null;
    }
    return null;
  }
  function key(title){
    return String(title??'').replace(/\b(book|volume|vol\.?|part)\s+(\d+(?:st|nd|rd|th)?\b|[a-z]+(?:[-\s]+[a-z]+){0,5})/giu,(raw,marker,phrase)=>{
      let value,used;
      if(/^\d/u.test(phrase)){value=Number.parseInt(phrase,10);used=phrase.length;}
      else{
        const tokens=[...phrase.toLowerCase().matchAll(/[a-z]+/gu)];
        for(let n=tokens.length;n>0;n--){value=written(tokens.slice(0,n).map(t=>t[0]));if(value!==null){used=tokens[n-1].index+tokens[n-1][0].length;break;}}
      }
      if(value===null||value===undefined)return raw;
      const label=/^vol/iu.test(marker)?'Volume':marker;
      return label+' '+value+phrase.slice(used);
    });
  }
  const compare=(left,right)=>collator.compare(key(left),key(right))||String(left??'').localeCompare(String(right??''));
  global.LibraryTitleSort=Object.freeze({compare,key});
})(globalThis);
// END SHARED NATURAL TITLE SORT
