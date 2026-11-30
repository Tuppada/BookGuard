/**
 * Screen-wide UI translation. Swaps visible English text for Hindi / Kannada from the dictionary in
 * uiStrings.ts, on every screen, without each component having to call translate().
 *
 * - Exact strings and regex patterns (for text with numbers in it) are supported.
 * - An element whose children are all text nodes is translated as one string (React splits
 *   "Total {unit}: {n}" into several text nodes), the result goes in the first node and the rest are blanked.
 * - The original English is remembered per node, so switching back to English or to another language is
 *   lossless, and React re-renders (new English text) are picked up and re-translated.
 * - Backend / AI-written text (e.g. chat replies) is not in the dictionary and stays as written.
 */
import type { Language } from './index';
import { UI_EXACT, UI_PATTERNS } from './uiStrings';

type Lang = Exclude<Language, 'en'>;

let current: Language = 'en';
let observer: MutationObserver | null = null;

const elState = new WeakMap<Element, { orig: string[]; shown: string[] }>();
const ATTRS = ['placeholder', 'title', 'aria-label'] as const;
const SKIP = new Set(['SCRIPT', 'STYLE', 'CODE', 'TEXTAREA']);

const patterns = (Object.keys(UI_PATTERNS) as Lang[]).reduce((acc, l) => {
  acc[l] = UI_PATTERNS[l].map(([re, out]) => [new RegExp(re), out] as [RegExp, string]);
  return acc;
}, {} as Record<Lang, [RegExp, string][]>);

// ---- Machine-translation fallback (anything the curated dictionary does not cover) ----------------------------
// Numbers / times / prices are masked as 9001, 9002… before translating, so "Complete payment within 00:49" is
// one cache entry, not one per second, and the real values are put back afterwards.
const BASE_URL = ((import.meta as any).env?.VITE_API_URL || '').replace(/\/+$/, '');
const loadCache = (l: Lang): Record<string, string> => {
  try { return JSON.parse(localStorage.getItem(`bg_mt_${l}`) || '{}'); } catch { return {}; }
};
const mtCache: Record<Lang, Record<string, string>> = { hi: loadCache('hi'), kn: loadCache('kn') };
const persist = (l: Lang) => { try { localStorage.setItem(`bg_mt_${l}`, JSON.stringify(mtCache[l])); } catch { /* storage full or blocked */ } };
const pending: Record<Lang, Set<string>> = { hi: new Set(), kn: new Set() };
const inflight = new Set<string>();
const failed = new Map<string, number>();
const RETRY_FAILED_AFTER_MS = 30_000;
let flushTimer: number | null = null;

const NUM = /\d[\d:,./-]*\d|\d/g;
function mask(text: string): { masked: string; nums: string[] } {
  const nums: string[] = [];
  const masked = text.replace(NUM, m => { nums.push(m); return String(9000 + nums.length); });
  return { masked, nums };
}
function unmask(out: string, nums: string[]): string | null {
  let r = out;
  for (let i = 0; i < nums.length; i++) {
    const tok = String(9001 + i);
    if (!r.includes(tok)) return null; // the translator dropped a number: keep the English instead
    r = r.split(tok).join(nums[i]);
  }
  return r;
}
function eligible(masked: string): boolean {
  if (masked.length > 600 || !/[A-Za-z]{3,}/.test(masked)) return false;
  if (/@|https?:|\bbk_|\bhld_|_[0-9a-z]{6,}/i.test(masked)) return false; // emails, urls, ids
  // single tokens: allow plain words ("Fare") and status words ("CONFIRMED"), skip codes like PNR, INTR-102
  if (!masked.includes(' ') && !/^[A-Za-z][a-z'-]{2,}$/.test(masked) && !/^[A-Z]{5,}$/.test(masked)) return false;
  return true;
}
function queue(lang: Lang, masked: string) {
  const key = `${lang}|${masked}`;
  const retryAfter = failed.get(key);
  if (inflight.has(key) || (retryAfter !== undefined && retryAfter > Date.now())) return;
  failed.delete(key);
  pending[lang].add(masked);
  if (flushTimer === null) flushTimer = window.setTimeout(flush, 250);
}

function isValidTranslation(source: string, translated: string | null): translated is string {
  return !!translated && translated !== source && unmask(translated, mask(source).nums) !== null;
}

function parseGoogleTranslation(data: unknown): string | null {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
  const translated = data[0].map(segment =>
    Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : ''
  ).join('');
  return translated.trim() ? translated : null;
}

async function translateWithGoogle(lang: Lang, text: string): Promise<string | null> {
  const query = new URLSearchParams({ client: 'gtx', sl: 'en', tl: lang, dt: 't', q: text });
  const res = await fetch(`https://translate.googleapis.com/translate_a/single?${query}`, {
    signal: AbortSignal.timeout(8000),
    credentials: 'omit',
    referrerPolicy: 'no-referrer'
  });
  return res.ok ? parseGoogleTranslation(await res.json()) : null;
}

async function flush() {
  flushTimer = null;
  let changed = false;
  for (const lang of ['hi', 'kn'] as Lang[]) {
    const batch = [...pending[lang]].slice(0, 50);
    batch.forEach(t => { pending[lang].delete(t); inflight.add(`${lang}|${t}`); });
    if (batch.length === 0) continue;
    const needsFallback: string[] = [];
    try {
      const res = await fetch(`${BASE_URL}/api/translate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang, texts: batch })
      });
      const data = res.ok ? await res.json() : null;
      batch.forEach((t, i) => {
        const out = data?.success ? data.translations?.[i] : null;
        if (isValidTranslation(t, out)) { mtCache[lang][t] = out; changed = true; } else needsFallback.push(t);
      });
    } catch {
      needsFallback.push(...batch);
    }

    let next = 0;
    let fallbackFailed = false;
    await Promise.all(Array.from({ length: Math.min(6, needsFallback.length) }, async () => {
      while (next < needsFallback.length) {
        const text = needsFallback[next++];
        try {
          const translated = await translateWithGoogle(lang, text);
          if (isValidTranslation(text, translated)) {
            mtCache[lang][text] = translated;
            changed = true;
          } else {
            failed.set(`${lang}|${text}`, Date.now() + RETRY_FAILED_AFTER_MS);
            fallbackFailed = true;
          }
        } catch {
          failed.set(`${lang}|${text}`, Date.now() + RETRY_FAILED_AFTER_MS);
          fallbackFailed = true;
        }
      }
    }));
    if (fallbackFailed) console.warn('[i18n] Some UI text could not be translated; it will be retried later.');
    persist(lang);
    batch.forEach(t => inflight.delete(`${lang}|${t}`));
  }
  if (changed && current !== 'en') setLanguage(current); // re-apply with the new translations
  if (pending.hi.size || pending.kn.size) flushTimer = window.setTimeout(flush, 250);
}

function translateString(text: string, lang: Language): string {
  if (lang === 'en') return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  const lead = text.slice(0, text.length - text.trimStart().length);
  const trail = text.slice(text.trimEnd().length);
  const squashed = trimmed.replace(/\s+/g, ' ');
  // "· Hold TTL expired…" / "• note": translate the sentence, keep the bullet
  const bullet = squashed.match(/^([·•–—-]\s+)(.+)$/);
  if (bullet) {
    const inner = translateString(bullet[2], lang);
    return inner === bullet[2] ? text : lead + bullet[1] + inner + trail;
  }
  const exact = UI_EXACT[lang as Lang][squashed];
  if (exact) return lead + exact + trail;
  for (const [re, out] of patterns[lang as Lang]) {
    if (re.test(squashed)) return lead + squashed.replace(re, out) + trail;
  }
  const { masked, nums } = mask(squashed);
  const cached = mtCache[lang as Lang][masked];
  if (cached !== undefined) {
    const r = unmask(cached, nums);
    return r === null ? text : lead + r + trail;
  }
  if (eligible(masked)) queue(lang as Lang, masked);
  return text;
}

const skipped = (el: Element | null) => !el || SKIP.has(el.tagName) || !!el.closest('[data-no-translate]');
const textOnly = (el: Element) => el.childNodes.length > 0 && Array.from(el.childNodes).every(n => n.nodeType === Node.TEXT_NODE);

/** Translates an element whose children are all text nodes, as one string. */
function processTextElement(el: Element) {
  const nodes = Array.from(el.childNodes) as Text[];
  const rec = elState.get(el);
  const orig = rec && rec.orig.length === nodes.length
    ? nodes.map((n, i) => (n.nodeValue === rec.shown[i] ? rec.orig[i] : n.nodeValue ?? ''))
    : nodes.map(n => n.nodeValue ?? '');
  const combined = orig.join('');
  const translated = translateString(combined, current);
  const shown = translated === combined ? orig : nodes.map((_, i) => (i === 0 ? translated : ''));
  nodes.forEach((n, i) => { if (n.nodeValue !== shown[i]) n.nodeValue = shown[i]; });
  elState.set(el, { orig, shown });
}

function processAttrs(el: Element) {
  for (const a of ATTRS) {
    const v = el.getAttribute(a);
    if (v === null) continue;
    const key = `data-i18n-${a}`;
    const shownKey = `data-i18n-shown-${a}`;
    const saved = el.getAttribute(key);
    const orig = saved !== null && el.getAttribute(shownKey) === v ? saved : v;
    const shown = translateString(orig, current);
    if (saved !== orig) el.setAttribute(key, orig);
    if (shown !== v) el.setAttribute(a, shown);
    el.setAttribute(shownKey, shown);
  }
}

function walk(root: Node) {
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  const el = root as Element;
  if (skipped(el)) return;
  processAttrs(el);
  if (textOnly(el)) { processTextElement(el); return; }
  el.childNodes.forEach(child => {
    if (child.nodeType === Node.ELEMENT_NODE) walk(child);
    else if (child.nodeType === Node.TEXT_NODE) processLooseText(child as Text);
  });
}

/** A text node that sits next to element siblings (e.g. "Hold ID: <code>…</code>"): translate it on its own. */
const looseState = new WeakMap<Text, { orig: string; shown: string }>();
function processLooseText(node: Text) {
  const cur = node.nodeValue ?? '';
  const rec = looseState.get(node);
  const orig = rec && cur === rec.shown ? rec.orig : cur;
  const shown = translateString(orig, current);
  if (shown !== cur) node.nodeValue = shown;
  looseState.set(node, { orig, shown });
}

export function setLanguage(lang: Language) {
  current = lang;
  if (typeof document === 'undefined') return;
  observer?.disconnect();
  try { walk(document.body); } catch (err) { console.warn('[i18n] walk failed:', err); } finally { observe(); }
}

const OPTS: MutationObserverInit = {
  childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [...ATTRS]
};

function observe() {
  if (typeof document === 'undefined') return;
  observer ??= new MutationObserver(records => {
    observer!.disconnect(); // our own writes must not retrigger us
    try {
      for (const r of records) {
        try {
          if (r.type === 'attributes') { processAttrs(r.target as Element); continue; }
          const host = r.type === 'characterData' ? (r.target as Node).parentElement : (r.target as Element);
          if (!host || skipped(host)) continue;
          if (r.type === 'childList') r.addedNodes.forEach(walk);
          if (textOnly(host)) processTextElement(host);
          else if (r.type === 'characterData') processLooseText(r.target as Text);
        } catch (err) {
          console.warn('[i18n] skipped a node:', err); // one bad node must not stop translation of the rest
        }
      }
    } finally {
      observer!.observe(document.body, OPTS); // always re-attach, or translation silently stops
    }
  });
  observer.observe(document.body, OPTS);
}
