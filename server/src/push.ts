// Push notifications to the user's devices, sent with Web Push (VAPID).
//
// Configure with environment variables (generate a pair with `npx web-push generate-vapid-keys`):
//   VAPID_PUBLIC_KEY   given to browsers when they subscribe (GET /api/push/public-key)
//   VAPID_PRIVATE_KEY  signs each push; keep it secret
//   VAPID_SUBJECT      how a push service can reach us, e.g. "mailto:hello@little-roots.app"
// Without the keys, notifications are printed to the console instead.

import type { NameReaction } from 'shared';
import {
  claimDueDigests,
  deletePushSubscription,
  getNotificationPreferences,
  listPushSubscriptions,
} from './database/database.ts';
import type { DueDigest, StoredPushSubscription } from './database/database.ts';

/** What the service worker shows (see client/public/sw.js). */
export interface PushPayload {
  title: string;
  body: string;
  /** Page to open when the notification is clicked. */
  url: string;
  /** Notifications with the same tag replace each other instead of piling up. */
  tag: string;
}

/** Thrown by a transport when the push service says the subscription no longer exists. */
export class SubscriptionGoneError extends Error {}

/** Something that delivers a push to one browser. Swappable so tests can capture pushes. */
export type PushTransport = (subscription: StoredPushSubscription, payload: PushPayload) => Promise<void>;

const DEFAULT_SUBJECT = 'mailto:hello@little-roots.app';

export function vapidPublicKey(): string | null {
  return process.env.VAPID_PUBLIC_KEY || null;
}

const webPushTransport: PushTransport = async (subscription, payload) => {
  // web-push is ESM-only; loaded here so nothing else (like the Jest tests) has to load it.
  const { sendNotification, WebPushError } = await import('web-push');
  try {
    await sendNotification(subscription, JSON.stringify(payload), {
      TTL: 24 * 60 * 60,
      urgency: 'high',
      vapidDetails: {
        subject: process.env.VAPID_SUBJECT ?? DEFAULT_SUBJECT,
        publicKey: process.env.VAPID_PUBLIC_KEY!,
        privateKey: process.env.VAPID_PRIVATE_KEY!,
      },
    });
  } catch (error) {
    // 404/410: the user turned notifications off or the browser dropped the subscription.
    if (error instanceof WebPushError && (error.statusCode === 404 || error.statusCode === 410)) {
      throw new SubscriptionGoneError(error.message);
    }
    throw error;
  }
};

const consoleTransport: PushTransport = async (subscription, payload) => {
  console.log(`[push] VAPID keys are not set, so this push was not sent: ${payload.title}: ${payload.body}`);
};

let transport: PushTransport | null = null;

/** For tests: replace how pushes are delivered. Pass null to go back to the default. */
export function setPushTransport(next: PushTransport | null): void {
  transport = next;
}

function deliver(): PushTransport {
  return transport ?? (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY ? webPushTransport : consoleTransport);
}

/** Sends the payload to every browser the user subscribed. Never throws. */
export async function notifyUser(userId: string, payload: PushPayload): Promise<void> {
  const subscriptions = await listPushSubscriptions(userId);
  await Promise.all(
    subscriptions.map(async (subscription) => {
      try {
        await deliver()(subscription, payload);
      } catch (error) {
        if (error instanceof SubscriptionGoneError) {
          await deletePushSubscription(subscription.endpoint);
        } else {
          console.error('[push] could not send a notification', error);
        }
      }
    }),
  );
}

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/** "Olivia", "Olivia and Ava", "Olivia, Ava and Mia", "Olivia, Ava, Mia and 2 more" */
function nameList(names: string[]): string {
  const shown = names.slice(0, 3);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  return shown.length <= 1 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** The partner liked new names: new matches first, otherwise a nudge to go look. */
export function digestPayload({ liker, liked, matches }: DueDigest): PushPayload {
  const who = firstName(liker.name);
  if (matches.length > 0) {
    return {
      title: matches.length === 1 ? `💚 You and ${who} have a new match!` : `💚 You and ${who} have ${matches.length} new matches!`,
      body: `You both love ${nameList(matches)}.`,
      url: '/matches',
      tag: 'partner-likes',
    };
  }
  return {
    title: `👀 Curious which names ${who} liked?`,
    body: `${who} just liked ${liked.length === 1 ? 'a new name' : `${liked.length} new names`}. Take a look and tell them what you think!`,
    url: '/matches',
    tag: 'partner-likes',
  };
}

const REACTION_TITLES: Partial<Record<NameReaction, (who: string, name: string) => string>> = {
  love: (who, name) => `😍 ${who} loves the name ${name}!`,
  cute: (who, name) => `🥰 ${who} thinks ${name} is cute!`,
};

export function reactionPayload(reactorName: string, name: string, reaction: NameReaction): PushPayload | null {
  const who = firstName(reactorName);
  const title = REACTION_TITLES[reaction];
  return title
    ? { title: title(who, name), body: `See what ${who} thinks of your other names.`, url: '/matches', tag: `reaction-${name.toLowerCase()}` }
    : null;
}

// Pushes still being sent, so tests can wait for them (see flushPushes).
const pending = new Set<Promise<void>>();

/** Runs `work` without making the request wait on push services. */
function inBackground(label: string, work: () => Promise<void>): void {
  const run = work()
    .catch((error: unknown) => console.error(`[push] ${label} failed`, error))
    .finally(() => pending.delete(run));
  pending.add(run);
}

/** The user reacted to a name in their partner's favorites: tell the partner, if they want that. */
export function notifyPartnerOfReaction(
  reactor: { name: string },
  partnerId: string,
  name: string,
  reaction: NameReaction,
): void {
  const payload = reactionPayload(reactor.name, name, reaction);
  if (!payload) return;
  inBackground('reaction notification', async () => {
    if ((await getNotificationPreferences(partnerId)).reactions) {
      await notifyUser(partnerId, payload);
    }
  });
}

/** How long someone has to stop liking before their partner gets the summary. */
export const DIGEST_QUIET_MS = 10 * 60 * 1000;
/** Someone who keeps liking still gets summarized this often. */
export const DIGEST_MAX_WAIT_MS = 30 * 60 * 1000;

/** Sends every like summary that's due. Called every minute by the server (see index.ts). */
export async function sendDueDigests(now = Date.now()): Promise<void> {
  const digests = await claimDueDigests(now, DIGEST_QUIET_MS, DIGEST_MAX_WAIT_MS);
  await Promise.all(digests.map((digest) => notifyUser(digest.partnerId, digestPayload(digest))));
}

/** For tests: waits until every background push has been handled. */
export async function flushPushes(): Promise<void> {
  while (pending.size > 0) {
    await Promise.all(pending);
  }
}
