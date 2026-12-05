// VocaSpot - Vocabulary spotter for English learners
// Copyright (C) 2026 Grapes Labs by Viet Hoa Nguyen
// Licensed under GPL v3 — see LICENSE for details

const DEBUG = false;

function debounce(fn, delay) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

const EXCLUDE_TAGS = new Set(['nav', 'header', 'footer', 'aside']);
const EXCLUDE_ROLES = new Set(['navigation', 'banner', 'complementary', 'contentinfo']);
const EXCLUDE_PATTERN = /nav|menu|header|footer|sidebar|\bad\b|banner|comment|related|recommend|share|social|cookie|popup|modal|newsletter|subscribe/i;

function isExcluded(el) {
  if (EXCLUDE_TAGS.has(el.tagName.toLowerCase())) return true;
  const role = el.getAttribute('role');
  if (role && EXCLUDE_ROLES.has(role)) return true;
  const id = el.id || '';
  const cls = el.getAttribute('class') || '';
  return EXCLUDE_PATTERN.test(id) || EXCLUDE_PATTERN.test(cls);
}

function hasExcludedAncestor(el) {
  let node = el.parentElement;
  while (node && node !== document.body) {
    if (isExcluded(node)) return true;
    node = node.parentElement;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Noise-element skipping
//
// NOTE: Step 4 of the spec requests a clone-then-remove approach, but cloned
// text nodes are detached from the live DOM — highlightWords() can't insert
// spans on the visible page from a clone. Instead we collect elements to skip
// into _scanSkip here, and filter them inside scanArticle's TreeWalker.
// Effect on the user is identical: noisy content is never scanned or
// highlighted, and the live DOM is never mutated by findArticleBody.
// ---------------------------------------------------------------------------

// Populated once per findArticleBody() call; read by scanArticle's acceptNode.
const _scanSkip = new Set();

const NOISE_TRIM_PATTERN = /author|byline|contributor|caption|figcaption|timestamp|\btag\b|topic|breadcrumb|share|related/i;

function populateScanSkip(articleNode) {
  for (const el of articleNode.querySelectorAll('*')) {
    const cls = el.getAttribute('class') || '';
    const id = el.id || '';
    if (NOISE_TRIM_PATTERN.test(cls) || NOISE_TRIM_PATTERN.test(id)) _scanSkip.add(el);
  }

  for (const el of articleNode.querySelectorAll('figure, aside')) {
    _scanSkip.add(el);
  }

  const firstP = articleNode.querySelector('p');
  if (firstP) {
    const wordCount = firstP.textContent.trim().split(/\s+/).filter(Boolean).length;
    if (wordCount < 12) {
      _scanSkip.add(firstP);
      if (DEBUG) console.log(`[VocaSpot] populateScanSkip: skipping short first <p> (${wordCount} words)`);
    }
  }
}

/**
 * Returns the live DOM node most likely to contain the main article text,
 * or null if nothing qualifies. As a side-effect, populates _scanSkip with
 * noisy child elements that scanArticle should ignore.
 */
function findArticleBody() {
  _scanSkip.clear();

  // Step 1 — collect candidates, excluding known chrome/navigation regions
  const candidates = [...document.querySelectorAll('article, main, div, section')].filter(
    el => !isExcluded(el) && !hasExcludedAncestor(el)
  );

  // Step 2 — score each candidate
  let winner = null;
  let highestScore = 0;
  let winnerParagraphCount = 0;

  for (const el of candidates) {
    const qualifying = [...el.querySelectorAll('p')].filter(
      p => p.textContent.trim().split(/\s+/).filter(Boolean).length > 20
    );
    if (qualifying.length < 3) continue;
    const totalTextLength = qualifying.reduce((sum, p) => sum + p.textContent.length, 0);
    const score = qualifying.length * totalTextLength;
    if (score > highestScore) {
      highestScore = score;
      winner = el;
      winnerParagraphCount = qualifying.length;
    }
  }

  // Step 3 — threshold check
  if (!winner) {
    if (DEBUG) console.log('[VocaSpot] no article body found');
    return null;
  }

  if (DEBUG) console.log(
    '[VocaSpot] article detected:',
    winner.tagName,
    (winner.getAttribute('class') || '').slice(0, 50),
    'score:', highestScore,
    'paragraphs:', winnerParagraphCount
  );

  // Step 4 — mark noise child elements to skip
  populateScanSkip(winner);
  return winner;
}

// ---------------------------------------------------------------------------
// CEFR wordlist — fetched once, shared across calls
// ---------------------------------------------------------------------------

const SKIP_INLINE_TAGS = new Set(['script', 'style', 'noscript', 'code', 'pre']);
// Text anywhere inside a link is never highlighted: clicking it would follow
// the link instead of opening the tooltip.
const LINK_SELECTOR = 'a, [role="link"]';
const WORD_RE = /\b[a-zA-Z]{4,}\b/g;

// Yield back to the event loop when we have held the thread longer than this.
const YIELD_AFTER_MS = 10;

let cefrWordlist = null;
// FIX 2: Re-throw after logging so cefrWordlistReady rejects on failure,
// preventing scanArticle from running with a null wordlist.
const cefrWordlistReady = fetch(chrome.runtime.getURL('data/cefr_wordlist.json'))
  .then(r => r.json())
  .then(data => { cefrWordlist = data; })
  .catch(err => {
    console.warn('[VocaSpot] Could not load word list (data/cefr_wordlist.json). ' +
      'Check the extension is installed correctly. Highlighting disabled.', err);
    throw err;
  });

// FIX 1: Guard against nlp being absent (lib/compromise.min.js not populated).
// Returns the base lemma via compromise when available, else returns lowercase.
function getLemma(word) {
  const lower = word.toLowerCase();
  if (typeof nlp !== 'function') return lower;
  // Articles repeat the same words many times, and each nlp() call is slow
  // compared with a Map lookup, so remember the result per word.
  const cached = _lemmaCache.get(lower);
  if (cached !== undefined) return cached;
  let lemma = lower;
  const doc = nlp(lower);
  // Browser compromise API: verbs().toInfinitive() / nouns().toSingular()
  // return '' when the word doesn't match that POS — safe to use as falsy.
  const infinitive = doc.verbs().toInfinitive().out('text');
  if (infinitive) {
    lemma = infinitive;
  } else {
    const singular = doc.nouns().toSingular().out('text');
    if (singular) lemma = singular;
  }
  _lemmaCache.set(lower, lemma);
  return lemma;
}
// Lives for the page's lifetime; a news article has a few thousand distinct
// words at most, so the memory cost is small.
const _lemmaCache = new Map();

// Yields to the event loop via setTimeout so the browser can handle paint/input.
function yieldToMain() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

/**
 * Walks all text nodes inside articleNode, finds words present in the CEFR
 * wordlist, and returns every occurrence in document order. Duplicates are
 * removed later, when words are picked for highlighting, so a word skipped in
 * one paragraph can still be highlighted further down the page.
 *
 * @param {Node} articleNode
 * @returns {Promise<Array<{word, lemma, cefrLevel, textNode, offset}>>}
 */
async function scanArticle(articleNode) {
  // FIX 2: If the wordlist fetch failed, cefrWordlistReady rejects here
  // and the caller receives a rejected promise instead of a silent crash.
  await cefrWordlistReady;

  const walker = document.createTreeWalker(
    articleNode,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const tag = node.parentElement?.tagName?.toLowerCase();
        if (SKIP_INLINE_TAGS.has(tag)) return NodeFilter.FILTER_REJECT;

        // closest() checks every ancestor, so this also catches nested markup
        // like <a><strong>word</strong></a> and links that wrap articleNode.
        if (node.parentElement?.closest(LINK_SELECTOR)) return NodeFilter.FILTER_REJECT;

        // Walk up to articleNode checking for byline/author ancestors.
        // Stop at articleNode itself to avoid scanning the full document tree.
        let el = node.parentElement;
        while (el && el !== articleNode) {
          if (_scanSkip.has(el)) return NodeFilter.FILTER_REJECT;
          el = el.parentElement;
        }

        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );

  const results = [];
  let totalWords = 0;
  let properNounSkips = 0;
  let cefrMatches = 0;

  let lastYield = performance.now();

  let textNode;
  while ((textNode = walker.nextNode())) {
    const text = textNode.nodeValue;
    WORD_RE.lastIndex = 0;
    let match;
    while ((match = WORD_RE.exec(text)) !== null) {
      totalWords++;
      const raw = match[0];

      const capitalised = raw[0] !== raw[0].toLowerCase();

      // Strategy 1: mid-sentence capitalised word → likely proper noun.
      // A word is at the start of a sentence when offset is 0 (start of text
      // node / block element) or the preceding non-whitespace char is . ! ?
      if (capitalised) {
        const wordOffset = match.index;
        if (wordOffset > 0) {
          const preceding = text.slice(0, wordOffset).trimEnd();
          const prevChar = preceding[preceding.length - 1];
          if (prevChar && !/[.!?]/.test(prevChar)) {
            properNounSkips++;
            continue;
          }
        }
      }

      // Strategy 2: ask compromise about the remaining capitalised words
      // (sentence starts). Use raw (original case) so compromise can use
      // capitalisation as a signal — "London" is detected as a place,
      // "london" is not. Lowercase words are skipped: compromise almost never
      // tags them as names, and running it on every word made the scan
      // ~250× slower.
      if (capitalised && typeof nlp === 'function') {
        const rawDoc = nlp(raw);
        if (rawDoc.has('#ProperNoun') || rawDoc.people().length > 0 || rawDoc.places().length > 0) {
          properNounSkips++;
          continue;
        }
      }

      // Prefer the word as written when the wordlist has it: compromise can
      // over-reduce words that are entries of their own ("media" -> "medium",
      // which has a different level). Otherwise look up the base form
      // ("negotiated" -> "negotiate", "policies" -> "policy").
      const lower = raw.toLowerCase();
      const lemma = cefrWordlist[lower] ? lower : getLemma(raw);
      const cefrLevel = cefrWordlist[lemma];
      if (!cefrLevel) continue;
      cefrMatches++;
      results.push({
        word: raw.toLowerCase(),
        lemma,
        cefrLevel,
        textNode,
        offset: match.index,
      });
    }

    // Yield after each text node if we've used the thread for too long.
    if (performance.now() - lastYield > YIELD_AFTER_MS) {
      await yieldToMain();
      lastYield = performance.now();
    }
  }

  if (DEBUG) console.log(
    `[VocaSpot] scanArticle: ${totalWords} words scanned, ` +
    `${properNounSkips} proper nouns skipped, ${cefrMatches} matched CEFR list`
  );
  return results;
}

// ---------------------------------------------------------------------------
// Filter and prioritise words for the user's level
// ---------------------------------------------------------------------------

const CEFR_ORDER = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
// Highlight amount presets chosen in the popup: the most words highlighted per
// screen-height of article text. Keys must match data-amount in popup.html.
const HIGHLIGHT_AMOUNTS = { light: 10, balanced: 20, heavy: 40, maximum: 100 };
const DEFAULT_HIGHLIGHTS = HIGHLIGHT_AMOUNTS.balanced;
// With "Also highlight higher levels" on, levels up to this many steps above
// the target level are preferred; levels further up only fill leftover slots.
const NEAR_LEVEL_RANGE = 2;

/**
 * Returns the highlight cap for the stored popup setting. Unknown values
 * fall back to the default.
 * @param {string} amount  "light" | "balanced" | "heavy" | "maximum"
 * @returns {number}
 */
function resolveMaxHighlights(amount) {
  return HIGHLIGHT_AMOUNTS[amount] ?? DEFAULT_HIGHLIGHTS;
}

const COMMON_WORDS_BLACKLIST = new Set([
  'found', 'known', 'united', 'remains',
  'growing', 'general', 'following',
  'received', 'taken', 'given', 'called',
  'second', 'later', 'early', 'once',
  'across', 'around', 'within', 'further',
  'already', 'always', 'never', 'often',
  'walker', 'royal', 'prior', 'medium',
  'current', 'recent', 'former', 'senior',
]);

// Returns a sort-priority for a word's part of speech (lower = higher priority).
// Nouns first, then verbs, then adjectives, then everything else.
// POS views (nouns/verbs/adjectives) return an empty view when the tag doesn't match.
function getPosRank(word) {
  if (typeof nlp !== 'function') return 3;
  const doc = nlp(word);
  if (doc.nouns().length > 0) return 0;
  if (doc.verbs().length > 0) return 1;
  if (doc.adjectives().length > 0) return 2;
  return 3;
}

/**
 * Takes one word from each queue in turn (round-robin) and appends it to
 * result until result holds maxCount words or every queue is empty.
 */
function takeRoundRobin(queues, result, maxCount) {
  for (let i = 0; result.length < maxCount; i++) {
    let took = false;
    for (const q of queues) {
      if (i < q.length && result.length < maxCount) {
        result.push(q[i]);
        took = true;
      }
    }
    if (!took) break;
  }
}

/**
 * Returns words at targetLevel, capped at maxHighlights.
 * When includeHigher is true, words above targetLevel are also kept.
 * When the cap applies:
 * - Near levels (targetLevel and up to NEAR_LEVEL_RANGE levels above it, e.g.
 *   A1, A2, B1 for A1) come first. Their slots are shared in turn
 *   (A1, A2, B1, A1, ...), and a level with fewer words leaves its unused
 *   slots to the others.
 * - Far levels (e.g. B2, C1, C2 for A1) only fill the slots left after that,
 *   shared the same way.
 * Within each level, nouns come first, then verbs, then adjectives, then others.
 *
 * @param {Array<{word, lemma, cefrLevel, textNode, offset}>} words
 * @param {string} targetLevel  e.g. "B2"
 * @param {boolean} [includeHigher=false]  also keep words above targetLevel
 * @param {number} [maxHighlights=DEFAULT_HIGHLIGHTS]
 * @returns {Array<{word, lemma, cefrLevel, textNode, offset}>}
 */
function filterByUserLevel(words, targetLevel, includeHigher = false, maxHighlights = DEFAULT_HIGHLIGHTS) {
  const targetIdx = CEFR_ORDER.indexOf(targetLevel);
  if (targetIdx === -1) {
    console.warn(`[VocaSpot] Unknown targetLevel: "${targetLevel}"`);
    return [];
  }

  const candidates = words.filter(w => {
    if (COMMON_WORDS_BLACKLIST.has(w.lemma)) return false;
    const idx = CEFR_ORDER.indexOf(w.cefrLevel);
    return includeHigher ? idx >= targetIdx : idx === targetIdx;
  });

  if (candidates.length <= maxHighlights) return candidates;

  // Group by level, then sort each group by POS rank. Precompute the rank once
  // per word so the sort comparator doesn't call nlp O(n log n) times — each
  // word is evaluated exactly once.
  const byLevel = new Map();
  for (const w of candidates) {
    if (!byLevel.has(w.cefrLevel)) byLevel.set(w.cefrLevel, []);
    byLevel.get(w.cefrLevel).push([getPosRank(w.lemma), w]);
  }
  const queueFor = l => byLevel.get(l).sort(([ra], [rb]) => ra - rb).map(([, w]) => w);
  const levels = CEFR_ORDER.filter(l => byLevel.has(l));
  const isNear = l => CEFR_ORDER.indexOf(l) - targetIdx <= NEAR_LEVEL_RANGE;

  const result = [];
  takeRoundRobin(levels.filter(isNear).map(queueFor), result, maxHighlights);
  takeRoundRobin(levels.filter(l => !isNear(l)).map(queueFor), result, maxHighlights);
  return result;
}

// ---------------------------------------------------------------------------
// Highlight per screen as the user scrolls
// ---------------------------------------------------------------------------

// Elements treated as one paragraph-sized unit of text. A text node with none
// of these inside the article uses its parent element instead.
const BLOCK_SELECTOR = 'p, li, blockquote, h1, h2, h3, h4, h5, h6, dd, dt, td, th, figcaption';
// Highlight paragraphs a little before they scroll into view (and when
// scrolling back up), so the user does not see highlights pop in.
const VIEW_MARGIN = '50% 0px 50% 0px';

let _viewObserver = null;
// Incremented by every main() run, so a slow older run can tell it has been
// superseded and must not start highlighting.
let _runId = 0;

function stopViewObserver() {
  _viewObserver?.disconnect();
  _viewObserver = null;
}

function getBlock(textNode, articleNode) {
  const parent = textNode.parentElement;
  const block = parent?.closest(BLOCK_SELECTOR);
  return block && articleNode.contains(block) ? block : parent;
}

/**
 * Highlights words paragraph by paragraph as paragraphs near the viewport,
 * keeping the density at about maxHighlights words per screen-height of text.
 *
 * Each paragraph earns maxHighlights × (its height ÷ viewport height) credits
 * when it first comes near the viewport and spends them on its own words.
 * Unspent credit carries over to the next paragraph (capped at one screen's
 * worth), so a paragraph with no matching words does not waste its share and
 * a long stretch without matches does not cause a burst later.
 * A lemma is highlighted at most once per page.
 */
function startViewportHighlighting(words, articleNode, settings) {
  const { targetLevel, includeHigherLevels, maxHighlights, highlightStyle } = settings;

  const wordsByBlock = new Map();
  for (const w of words) {
    const block = getBlock(w.textNode, articleNode);
    if (!block) continue;
    if (!wordsByBlock.has(block)) wordsByBlock.set(block, []);
    wordsByBlock.get(block).push(w);
  }

  const highlightedLemmas = new Set();
  let credit = 0;
  let total = 0;

  stopViewObserver();
  const observer = new IntersectionObserver(entries => {
    const ready = entries
      .filter(e => e.isIntersecting)
      .sort((a, b) =>
        a.target.compareDocumentPosition(b.target) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
      );
    if (ready.length === 0) return;

    const viewportHeight = window.innerHeight || 800;
    const toHighlight = [];
    for (const entry of ready) {
      observer.unobserve(entry.target);
      // Count the gap to the next paragraph too, or ~20% of each screen of
      // text earns no slots. Adjacent vertical margins collapse into one gap,
      // so add the larger margin once, not both.
      const style = getComputedStyle(entry.target);
      const gap = Math.max(parseFloat(style.marginTop) || 0, parseFloat(style.marginBottom) || 0);
      const share = maxHighlights * (entry.boundingClientRect.height + gap) / viewportHeight;
      credit = Math.min(maxHighlights, credit + share);

      const slots = Math.floor(credit);
      if (slots < 1) continue;

      // First occurrence of each lemma in this paragraph, minus lemmas
      // already highlighted higher up the page.
      const seen = new Set(highlightedLemmas);
      const candidates = [];
      for (const w of wordsByBlock.get(entry.target) ?? []) {
        if (seen.has(w.lemma)) continue;
        seen.add(w.lemma);
        candidates.push(w);
      }

      const picked = filterByUserLevel(candidates, targetLevel, includeHigherLevels, slots);
      for (const w of picked) highlightedLemmas.add(w.lemma);
      credit -= picked.length;
      toHighlight.push(...picked);
    }

    if (toHighlight.length === 0) return;
    total += toHighlight.length;
    highlightWords(toHighlight, highlightStyle);
    if (DEBUG) console.log(
      `[VocaSpot] viewport: +${toHighlight.length} (total ${total}):`,
      toHighlight.map(w => `${w.word} (${w.cefrLevel})`)
    );
  }, { rootMargin: VIEW_MARGIN });

  for (const block of wordsByBlock.keys()) observer.observe(block);
  _viewObserver = observer;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function removeHighlights() {
  stopViewObserver();
  for (const span of [...document.querySelectorAll('.vs-highlight')]) {
    const parent = span.parentNode;
    if (!parent) continue;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
    parent.normalize();
  }
  hideTooltip();
  hideSidebar();
}

async function main() {
  const runId = ++_runId;
  stopViewObserver();
  try {
    const {
      targetLevel = 'B2',
      highlightStyle = 'underline-dashed',
      includeHigherLevels = false,
      highlightAmount = 'balanced',
    } = await chrome.storage.sync.get({
      targetLevel: 'B2',
      highlightStyle: 'underline-dashed',
      includeHigherLevels: false,
      highlightAmount: 'balanced',
    });
    const maxHighlights = resolveMaxHighlights(highlightAmount);
    if (DEBUG) console.log(
      `[VocaSpot] Target level: ${targetLevel}${includeHigherLevels ? ' and above' : ''}, ` +
      `max ${maxHighlights} highlights per screen`
    );

    const articleNode = findArticleBody();
    if (!articleNode) {
      if (DEBUG) console.log('[VocaSpot] no article body found');
      return;
    }

    let words;
    performance.mark('vs-scan-start');
    try {
      words = await scanArticle(articleNode);
    } catch (err) {
      console.warn('[VocaSpot] main: word scan could not complete:', err);
      return;
    }
    performance.mark('vs-scan-end');
    performance.measure('VocaSpot: scanArticle', 'vs-scan-start', 'vs-scan-end');

    // A newer run (settings change, SPA navigation) started while we scanned.
    if (runId !== _runId) return;

    startViewportHighlighting(words, articleNode, {
      targetLevel, includeHigherLevels, maxHighlights, highlightStyle,
    });
    init();

    // Watch for large DOM mutations that indicate a SPA navigated to a new article
    // (e.g. BBC, Guardian). Disconnect any previous observer first so we don't
    // accumulate listeners across re-scans.
    if (_spaObserver) _spaObserver.disconnect();
    const _debouncedRescan = debounce(async () => {
      stopViewObserver();
      for (const span of document.querySelectorAll('.vs-highlight')) {
        span.replaceWith(document.createTextNode(span.textContent));
      }
      hideTooltip();
      await main();
    }, 1500);

    _spaObserver = new MutationObserver((mutations) => {
      // Exclude mutations that originated inside #vs-tooltip. When showTooltip()
      // writes the context sentence + definition into the tooltip's child elements,
      // those childList mutations land here (the tooltip is a direct child of
      // document.body). Without this filter the accumulated text length regularly
      // exceeds 200 chars and incorrectly schedules a rescan, so hideTooltip()
      // fires ~1500 ms later. Manual-lookup tooltips escaped this only because
      // they omit the context sentence, keeping the char count under the threshold.
      const pageMutations = mutations.filter(m => !m.target.closest?.('#vs-tooltip'));
      if (pageMutations.length === 0) return;

      // Ignore mutations caused by our own highlight insertions or UI elements.
      for (const m of pageMutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.classList?.contains('vs-highlight')) return;
          if (typeof node.id === 'string' && node.id.startsWith('vs-')) return;
        }
      }
      // Only re-scan when a meaningful amount of new text was added.
      let newChars = 0;
      for (const m of pageMutations) {
        for (const node of m.addedNodes) {
          newChars += node.textContent?.length ?? 0;
        }
      }
      if (newChars <= 200) return;
      _debouncedRescan();
    });
    _spaObserver.observe(document.body, { childList: true, subtree: true });
  } catch (err) {
    console.warn('[VocaSpot] unexpected error in main — extension did not crash the page:', err);
  }
}

// Run after the page is idle so we never block initial render or user interaction.
// timeout: 2000 guarantees the callback fires within 2 s even if the page never
// goes fully idle (common on news sites with continuous ad/analytics scripts).
// The typeof guard is a safety net; requestIdleCallback is available in all
// Chromium builds, but an explicit fallback makes the intent clear.
const scheduleIdle = typeof requestIdleCallback === 'function'
  ? cb => requestIdleCallback(cb, { timeout: 2000 })
  : cb => setTimeout(cb, 0);

scheduleIdle(async () => {
  const { disabledSites = [] } = await chrome.storage.sync.get({ disabledSites: [] });
  if (disabledSites.includes(window.location.hostname)) {
    if (DEBUG) console.log('[VocaSpot] disabled on this site, skipping');
    return;
  }
  _selectionActive = true;
  main().catch(err => console.error('[VocaSpot] main error:', err));
});

let _rescanTimer = null;
let _spaObserver = null;
let _selectionActive = false;

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action !== 'settingsUpdated') return;
  clearTimeout(_rescanTimer);
  _rescanTimer = setTimeout(async () => {
    removeHighlights();
    removeLookupButton();
    _selectionActive = false;
    _spaObserver?.disconnect();

    const { disabledSites = [] } = await chrome.storage.sync.get({ disabledSites: [] });
    if (disabledSites.includes(window.location.hostname)) return;

    _selectionActive = true;
    main().catch(err => console.error('[VocaSpot] re-scan error:', err));
  }, 150);
});

// ---------------------------------------------------------------------------
// Manual word selection lookup
// ---------------------------------------------------------------------------

document.addEventListener('mousedown', (e) => {
  if (e.target.closest && e.target.closest('#vs-lookup-btn')) return;
  if (typeof removeLookupButton === 'function') removeLookupButton();
});

document.addEventListener('mouseup', (e) => {
  if (!_selectionActive) return;
  if (e.target.closest && (
    e.target.closest('#vs-tooltip') ||
    e.target.closest('#vs-sidebar-host') ||
    e.target.closest('#vs-lookup-btn')
  )) return;

  const selection = window.getSelection();
  const selectedText = selection?.toString().trim();

  if (!selectedText) return;
  if (selectedText.length > 40) return;
  if (selectedText.split(/\s+/).length > 3) return;
  if (/^[^a-zA-Z]+$/.test(selectedText)) return;

  let cleaned = selectedText.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '').trim();
  if (!cleaned) return;

  const range = selection.getRangeAt(0);

  // If the selection is entirely inside one highlight span, the click handler
  // will deal with it (e.g. double-click on a highlighted word). Don't show
  // a lookup button — that would leave two competing handlers active.
  const startHighlight = range.startContainer.parentElement?.closest('.vs-highlight');
  const endHighlight = range.endContainer.parentElement?.closest('.vs-highlight');
  if (startHighlight && startHighlight === endHighlight) return;

  const rect = range.getBoundingClientRect();

  if (typeof showLookupButton === 'function') showLookupButton(cleaned, rect);
});

document.addEventListener('scroll', () => {
  const btn = document.getElementById('vs-lookup-btn');
  if (btn) btn.remove();
}, { passive: true, capture: true });
