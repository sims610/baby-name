// Origin and meaning of any first name: the built-in list first (nameInfo.ts), then names
// saved earlier, and only then a question to Google Gemini, whose answer is saved so each
// name is looked up at most once.
//
// Configure with an environment variable (see server/.env.example):
//   GEMINI_API_KEY  free key from https://aistudio.google.com; without it, unknown names stay unknown
//   GEMINI_MODEL    optional, defaults to gemini-3.5-flash-lite

import type { NameInfo } from 'shared';
import { getCachedMeanings, getNameInfo, saveMeaning } from './database/database.ts';

/** Asks an outside source about a name. Swappable so tests don't call Gemini. */
export type MeaningLookup = (name: string) => Promise<{ origin: string; meaning: string }>;

/** Thrown when Gemini says we're asking too often (HTTP 429). */
export class MeaningRateLimitError extends Error {}

/**
 * Thrown by getNameMeaning when a lookup was needed but couldn't happen right now
 * (rate limit, Gemini down, bad answer). Nothing was saved, so asking later can work.
 */
export class MeaningUnavailableError extends Error {}

// Google retires models for new keys now and then (gemini-2.5-flash went in late 2026);
// GEMINI_MODEL switches to another without a code change.
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

function geminiEndpoint(): string {
  const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

// Column sizes in the name_meanings table.
const MAX_NAME_LENGTH = 50;
const MAX_ORIGIN_LENGTH = 255;
const MAX_MEANING_LENGTH = 500;

/** The free tier allows 15 requests a minute; stay a little under it. */
const MAX_LOOKUPS_PER_MINUTE = 12;

const UNKNOWN = 'Unknown';

/**
 * Tidies a name for lookup: trims and collapses spaces. Returns null for anything
 * that isn't a plausible first name (empty, too long, digits or symbols).
 */
export function normalizeName(name: string): string | null {
  const cleaned = name.trim().replace(/\s+/g, ' ');
  if (cleaned.length === 0 || cleaned.length > MAX_NAME_LENGTH || !/^[\p{L}\p{M}' -]+$/u.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function prompt(name: string): string {
  return [
    `What is the origin and meaning of the first name "${name}"?`,
    // Asking for the word-by-word breakdown first noticeably improves compound names
    // (Igbo, Yoruba, Akan and the like); the breakdown itself isn't saved or shown.
    'Many names, especially in African languages such as Igbo, Yoruba or Akan, are compounds or short sentences:',
    'first split the name into its parts and translate each part, then give the meaning of the whole as people who use the name understand it.',
    'Reply with JSON: "parts" is your word-by-word breakdown,',
    '"origin" is the language or culture it comes from in a few words (like "Hebrew" or "Igbo"),',
    'and "meaning" is one or two short sentences: the literal meaning in quotes, then what the name expresses, like:',
    '{"parts": "adal = noble", "origin": "Germanic", "meaning": "From adal: \\"noble.\\" A medieval name revived in the 1800s."}',
    `If "${name}" isn't a first name you know, reply with "${UNKNOWN}" for origin and meaning. Don't guess.`,
  ].join(' ');
}

const geminiLookup: MeaningLookup = async (name) => {
  const response = await fetch(geminiEndpoint(), {
    method: 'POST',
    headers: {
      'x-goog-api-key': process.env.GEMINI_API_KEY ?? '',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt(name) }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: { parts: { type: 'STRING' }, origin: { type: 'STRING' }, meaning: { type: 'STRING' } },
          required: ['parts', 'origin', 'meaning'],
          // The breakdown comes first, so the meaning is written with it in view.
          propertyOrdering: ['parts', 'origin', 'meaning'],
        },
        temperature: 0.2,
      },
    }),
  });
  if (response.status === 429) {
    throw new MeaningRateLimitError('Gemini rate limit reached');
  }
  if (!response.ok) {
    throw new Error(`Gemini rejected the request (${response.status}): ${await response.text()}`);
  }
  const body = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = body.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Gemini sent no answer');
  }
  return JSON.parse(text);
};

let lookup: MeaningLookup | null = null;

/** For tests: replace how names are looked up. Pass null to go back to the default. */
export function setMeaningLookup(next: MeaningLookup | null): void {
  lookup = next;
  recentLookups.length = 0;
  inFlight.clear();
}

/** The lookup to use, or null when none is configured (no API key). */
function currentLookup(): MeaningLookup | null {
  return lookup ?? (process.env.GEMINI_API_KEY ? geminiLookup : null);
}

// When recent lookups happened, to stay under the free tier's per-minute limit.
const recentLookups: number[] = [];

function underRateLimit(): boolean {
  const minuteAgo = Date.now() - 60_000;
  while (recentLookups.length > 0 && recentLookups[0] < minuteAgo) {
    recentLookups.shift();
  }
  if (recentLookups.length >= MAX_LOOKUPS_PER_MINUTE) {
    return false;
  }
  recentLookups.push(Date.now());
  return true;
}

function clean(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed;
}

// Lookups in progress, keyed by lowercased name, so two requests for a new name share one call.
const inFlight = new Map<string, Promise<NameInfo>>();

async function lookUpAndSave(name: string, ask: MeaningLookup): Promise<NameInfo> {
  if (!underRateLimit()) {
    console.error(`[meaning] skipped looking up "${name}": over ${MAX_LOOKUPS_PER_MINUTE} lookups a minute`);
    throw new MeaningUnavailableError('Too many lookups right now');
  }
  try {
    const answer = await ask(name);
    const origin = clean(answer?.origin, MAX_ORIGIN_LENGTH);
    const meaning = clean(answer?.meaning, MAX_MEANING_LENGTH);
    if (!origin || !meaning) {
      throw new Error(`unexpected answer: ${JSON.stringify(answer)}`);
    }
    const info = { name, origin, meaning };
    // "Unknown" is saved too, so we don't keep asking about a name nobody knows.
    await saveMeaning(info);
    return info;
  } catch (error) {
    // Nothing is saved, so the next visit tries again.
    console.error(`[meaning] couldn't look up "${name}":`, error instanceof Error ? error.message : error);
    throw new MeaningUnavailableError('The lookup failed', { cause: error });
  }
}

/**
 * Origin and meaning of a first name, looking it up with Gemini the first time.
 * Null if the name isn't valid or no API key is set. May return "Unknown" for both
 * when Gemini didn't recognize the name. Throws MeaningUnavailableError when a
 * lookup was needed but failed or was rate limited.
 */
export async function getNameMeaning(rawName: string): Promise<NameInfo | null> {
  const name = normalizeName(rawName);
  if (!name) {
    return null;
  }
  const builtIn = getNameInfo(name);
  if (builtIn) {
    return builtIn;
  }
  const key = name.toLowerCase();
  const saved = (await getCachedMeanings([name])).get(key);
  if (saved) {
    return saved;
  }
  const ask = currentLookup();
  if (!ask) {
    return null;
  }
  let pending = inFlight.get(key);
  if (!pending) {
    pending = lookUpAndSave(name, ask).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}
