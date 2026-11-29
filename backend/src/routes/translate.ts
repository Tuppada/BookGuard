import { FastifyInstance } from 'fastify';

/**
 * UI translation fallback. The frontend ships a curated Hindi / Kannada dictionary; anything not in it
 * (AI chat replies, booking messages, rarely seen labels) is machine-translated here and cached, so each
 * distinct string is translated once. The frontend caches results too. On any failure the original English
 * is returned, so the UI never breaks.
 */
const LANGS = new Set(['hi', 'kn']);
const ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const MAX_TEXTS = 60;
const MAX_LEN = 600;
const CONCURRENCY = 6;

const cache = new Map<string, string>();

async function translateOne(lang: string, text: string): Promise<string> {
  const key = `${lang}|${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  try {
    const url = `${ENDPOINT}?client=gtx&sl=en&tl=${lang}&dt=t&q=${encodeURIComponent(text)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return text;
    const data: any = await res.json();
    const out = Array.isArray(data?.[0]) ? data[0].map((seg: any) => seg?.[0] ?? '').join('') : '';
    if (!out.trim()) return text;
    cache.set(key, out);
    return out;
  } catch {
    return text;
  }
}

export default async function translateRoutes(fastify: FastifyInstance) {
  fastify.post('/api/translate', async (req, reply) => {
    const { lang, texts } = (req.body ?? {}) as { lang?: string; texts?: unknown };
    if (!lang || !LANGS.has(lang) || !Array.isArray(texts) || texts.length === 0 || texts.length > MAX_TEXTS ||
        !texts.every(t => typeof t === 'string' && t.length > 0 && t.length <= MAX_LEN)) {
      return reply.status(400).send({ success: false, error: 'INVALID_TRANSLATE_REQUEST', message: `lang must be hi or kn and texts a list of 1-${MAX_TEXTS} strings (max ${MAX_LEN} chars each).` });
    }
    const list = texts as string[];
    const out: string[] = new Array(list.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await translateOne(lang, list[i]);
      }
    }));
    return reply.send({ success: true, lang, translations: out });
  });
}
