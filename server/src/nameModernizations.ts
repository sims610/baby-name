// Three modern takes on a first name (Mildred → Millie, Mila, …), asked of Claude the first
// time and saved, so each name costs at most one call.
//
// Configure with environment variables:
//   ANTHROPIC_API_KEY  key from https://platform.claude.com; without it, the feature is off
//   CLAUDE_MODEL       optional, defaults to claude-opus-5-5

import Anthropic from '@anthropic-ai/sdk';
import type { NameModernization } from 'shared';
import { getCachedModernizations, saveModernizations } from './database/database.ts';
import { normalizeName } from './nameMeaning.ts';

/** Asks an outside source for modern versions of a name. Swappable so tests don't call Claude. */
export type ModernizationLookup = (name: string) => Promise<NameModernization[]>;

/**
 * Thrown by getNameModernizations when a lookup was needed but couldn't happen right now
 * (rate limit, Claude down, bad answer). Nothing was saved, so asking later can work.
 */
export class ModernizationUnavailableError extends Error {}

const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

export const MODERNIZATION_COUNT = 3;
const MAX_REASON_LENGTH = 200;
const MAX_LOOKUPS_PER_MINUTE = 20;

const SCHEMA = {
  type: 'object',
  properties: {
    modernizations: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, reason: { type: 'string' } },
        required: ['name', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['modernizations'],
  additionalProperties: false,
};

function prompt(name: string): string {
  return [
    `A parent is considering the first name "${name}" because it's in their family tree, and would like a fresher version of it.`,
    `Suggest exactly ${MODERNIZATION_COUNT} modern first names that clearly grow out of "${name}":`,
    'nicknames or short forms that now stand alone, updated spellings, or close relatives from the same root.',
    `Each must be a real name people give babies today, and different from "${name}".`,
    'For each, "reason" is one short sentence saying how it connects to the original, like',
    '{"name": "Millie", "reason": "A cheerful short form of Mildred that is popular on its own today."}',
  ].join(' ');
}

let client: Anthropic | null = null;

const claudeLookup: ModernizationLookup = async (name) => {
  client ??= new Anthropic();
  const response = await client.beta.messages.create({
    model: process.env.CLAUDE_MODEL || DEFAULT_CLAUDE_MODEL,
    max_tokens: 2000,
    // If Claude's safety checks decline (very unlikely for a name), the API retries on a fallback model.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: prompt(name) }],
  });
  if (response.stop_reason === 'refusal') {
    throw new Error(`Claude declined (${response.stop_details?.category ?? 'no category'})`);
  }
  const text = response.content.find((block) => block.type === 'text');
  if (!text || text.type !== 'text') {
    throw new Error(`Claude sent no answer (stop reason: ${response.stop_reason})`);
  }
  const parsed = JSON.parse(text.text) as { modernizations?: NameModernization[] };
  return parsed.modernizations ?? [];
};

let lookup: ModernizationLookup | null = null;

/** For tests: replace how names are modernized. Pass null to go back to the default. */
export function setModernizationLookup(next: ModernizationLookup | null): void {
  lookup = next;
  recentLookups.length = 0;
  inFlight.clear();
}

/** The lookup to use, or null when none is configured (no API key). */
function currentLookup(): ModernizationLookup | null {
  return lookup ?? (process.env.ANTHROPIC_API_KEY ? claudeLookup : null);
}

// When recent lookups happened, so a burst of new names can't run up the bill.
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

/**
 * Keeps only plausible, distinct names that differ from the original, at most
 * MODERNIZATION_COUNT of them. Exported for tests.
 */
export function cleanModernizations(original: string, answer: unknown): NameModernization[] {
  if (!Array.isArray(answer)) return [];
  const seen = new Set([original.toLowerCase()]);
  const result: NameModernization[] = [];
  for (const item of answer) {
    const name = typeof item?.name === 'string' ? normalizeName(item.name) : null;
    const reason = typeof item?.reason === 'string' ? item.reason.trim() : '';
    if (!name || !reason || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    result.push({
      name,
      reason: reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH - 1)}…` : reason,
    });
    if (result.length === MODERNIZATION_COUNT) break;
  }
  return result;
}

// Lookups in progress, keyed by lowercased name, so two requests for a new name share one call.
const inFlight = new Map<string, Promise<NameModernization[]>>();

async function lookUpAndSave(name: string, ask: ModernizationLookup): Promise<NameModernization[]> {
  if (!underRateLimit()) {
    console.error(`[modernize] skipped "${name}": over ${MAX_LOOKUPS_PER_MINUTE} lookups a minute`);
    throw new ModernizationUnavailableError('Too many lookups right now');
  }
  try {
    const modernizations = cleanModernizations(name, await ask(name));
    if (modernizations.length === 0) {
      throw new Error('no usable names in the answer');
    }
    await saveModernizations(name, modernizations);
    return modernizations;
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) {
      console.error(`[modernize] Claude rate limit reached for "${name}"`);
    } else if (error instanceof Anthropic.APIError) {
      console.error(`[modernize] Claude API error ${error.status} for "${name}":`, error.message);
    } else {
      console.error(`[modernize] couldn't modernize "${name}":`, error instanceof Error ? error.message : error);
    }
    throw new ModernizationUnavailableError('The lookup failed', { cause: error });
  }
}

/**
 * Modern versions of a first name, asking Claude the first time. Null if the name
 * isn't valid or no API key is set. Throws ModernizationUnavailableError when a
 * lookup was needed but failed or was rate limited.
 */
export async function getNameModernizations(rawName: string): Promise<NameModernization[] | null> {
  const name = normalizeName(rawName);
  if (!name) {
    return null;
  }
  const saved = await getCachedModernizations(name);
  if (saved) {
    return saved;
  }
  const ask = currentLookup();
  if (!ask) {
    return null;
  }
  const key = name.toLowerCase();
  let pending = inFlight.get(key);
  if (!pending) {
    pending = lookUpAndSave(name, ask).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}
