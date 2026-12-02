import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';
import request from 'supertest';
import app from '../service.ts';
import { DIGEST_MAX_WAIT_MS, DIGEST_QUIET_MS, flushPushes, sendDueDigests, setPushTransport, SubscriptionGoneError } from '../push.ts';
import type { PushPayload } from '../push.ts';
import { listPushSubscriptions } from '../database/database.ts';
import type { StoredPushSubscription } from '../database/database.ts';

// Pushes are captured here instead of being sent.
const sent: { subscription: StoredPushSubscription; payload: PushPayload }[] = [];
// Endpoints the fake push service says no longer exist.
const gone = new Set<string>();

beforeAll(() =>
  setPushTransport(async (subscription, payload) => {
    if (gone.has(subscription.endpoint)) {
      throw new SubscriptionGoneError('410 Gone');
    }
    sent.push({ subscription, payload });
  }),
);
afterAll(() => setPushTransport(null));
afterEach(async () => {
  // Summaries left over from one test must not show up in the next.
  await sendDueDigests(Date.now() + DIGEST_MAX_WAIT_MS * 10);
  sent.length = 0;
  gone.clear();
});

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function registerUser(name: string): Promise<{ token: string; id: string }> {
  const email = `${name.toLowerCase()}-${crypto.randomUUID()}@test.com`;
  const res = await request(app).post('/api/auth').send({ name, email, password: 'secret' }).expect(201);
  return { token: res.body.token, id: res.body.user.id };
}

async function linkedPair() {
  const you = await registerUser('Pat');
  const partner = await registerUser('Sam');
  const { body } = await request(app).get('/api/partner').set(auth(partner.token)).expect(200);
  await request(app).post('/api/partner').set(auth(you.token)).send({ code: body.inviteCode }).expect(200);
  return { you, partner };
}

function fakeSubscription() {
  return {
    endpoint: `https://push.example.com/send/${crypto.randomUUID()}`,
    keys: { p256dh: 'BPublicKey', auth: 'authSecret' },
  };
}

async function subscribe(token: string, subscription = fakeSubscription()) {
  await request(app).post('/api/push/subscribe').set(auth(token)).send(subscription).expect(201);
  return subscription;
}

async function like(token: string, name: string) {
  await request(app).post('/api/name').set(auth(token)).send({ name, gender: 'girl' }).expect(201);
  await flushPushes();
}

describe('push subscriptions', () => {
  test('gives out the public key without signing in', async () => {
    const res = await request(app).get('/api/push/public-key');

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('publicKey');
  });

  test('needs a sign-in to subscribe or unsubscribe', async () => {
    await request(app).post('/api/push/subscribe').send(fakeSubscription()).expect(401);
    await request(app).delete('/api/push/subscribe').send({ endpoint: 'https://push.example.com/x' }).expect(401);
  });

  test('rejects something that is not a push subscription', async () => {
    const { token } = await registerUser('Pat');

    for (const body of [{}, { endpoint: 'https://push.example.com/x' }, { ...fakeSubscription(), endpoint: 'http://insecure' }]) {
      await request(app).post('/api/push/subscribe').set(auth(token)).send(body).expect(400);
    }
  });

  test('saves a subscription and forgets it again', async () => {
    const { token, id } = await registerUser('Pat');
    const subscription = await subscribe(token);

    expect(await listPushSubscriptions(id)).toEqual([subscription]);

    await request(app).delete('/api/push/subscribe').set(auth(token)).send({ endpoint: subscription.endpoint }).expect(200);
    expect(await listPushSubscriptions(id)).toEqual([]);
  });

  test('moves a browser to whoever subscribed it last', async () => {
    const first = await registerUser('Pat');
    const second = await registerUser('Sam');
    const subscription = await subscribe(first.token);

    await subscribe(second.token, subscription);

    expect(await listPushSubscriptions(first.id)).toEqual([]);
    expect(await listPushSubscriptions(second.id)).toEqual([subscription]);
  });

  test("can't unsubscribe someone else's browser", async () => {
    const owner = await registerUser('Pat');
    const other = await registerUser('Sam');
    const subscription = await subscribe(owner.token);

    await request(app).delete('/api/push/subscribe').set(auth(other.token)).send({ endpoint: subscription.endpoint }).expect(200);

    expect(await listPushSubscriptions(owner.id)).toEqual([subscription]);
  });
});

// Sends the summaries that would be due once everyone has been quiet long enough.
async function afterQuietPeriod() {
  await sendDueDigests(Date.now() + DIGEST_QUIET_MS + 1000);
}

const react = (token: string, name: string, reaction: string) =>
  request(app).put(`/api/partner/reactions/${encodeURIComponent(name)}`).set(auth(token)).send({ reaction });

describe('like summaries', () => {
  test('tells you about new matches once your partner stops liking', async () => {
    const { you, partner } = await linkedPair();
    const subscription = await subscribe(you.token);
    await like(you.token, 'Olivia');
    await like(you.token, 'Ava');

    await like(partner.token, 'olivia');
    await like(partner.token, 'Ava');
    await like(partner.token, 'Luna');
    // Not yet: they might still be swiping.
    await sendDueDigests();
    expect(sent).toEqual([]);

    await afterQuietPeriod();

    expect(sent).toEqual([
      {
        subscription,
        payload: {
          title: '💚 You and Sam have 2 new matches!',
          body: 'You both love olivia and Ava.',
          url: '/matches',
          tag: 'partner-likes',
        },
      },
    ]);
  });

  test('without a match, invites you to look at what they liked', async () => {
    const { you, partner } = await linkedPair();
    await subscribe(you.token);
    await like(partner.token, 'Mia');
    await like(partner.token, 'Luna');

    await afterQuietPeriod();

    expect(sent.map((push) => push.payload.title)).toEqual(['👀 Curious which names Sam liked?']);
    expect(sent[0].payload.body).toBe('Sam just liked 2 new names. Take a look and tell them what you think!');
  });

  test('sends one summary per batch, and a new one for the next batch', async () => {
    const { you, partner } = await linkedPair();
    await subscribe(you.token);
    await like(partner.token, 'Mia');
    await afterQuietPeriod();
    await afterQuietPeriod();
    expect(sent).toHaveLength(1);

    await like(partner.token, 'Luna');
    await afterQuietPeriod();

    expect(sent).toHaveLength(2);
    expect(sent[1].payload.body).toBe('Sam just liked a new name. Take a look and tell them what you think!');
  });

  test("still summarizes someone who doesn't stop liking", async () => {
    const { you, partner } = await linkedPair();
    await subscribe(you.token);
    await like(partner.token, 'Mia');

    // Just past the max wait, even though the last like is "recent" at that time.
    await sendDueDigests(Date.now() + DIGEST_MAX_WAIT_MS + 1000);

    expect(sent).toHaveLength(1);
  });

  test('stays quiet without a partner, with private favorites, or when turned off', async () => {
    const loner = await registerUser('Lee');
    await subscribe(loner.token);
    await like(loner.token, 'Mia');

    const secret = await linkedPair();
    await subscribe(secret.you.token);
    await request(app).put('/api/settings').set(auth(secret.partner.token)).send({ favoritesVisibility: 'private' }).expect(200);
    await like(secret.partner.token, 'Mia');

    const off = await linkedPair();
    await subscribe(off.you.token);
    await request(app)
      .put('/api/settings/notifications')
      .set(auth(off.you.token))
      .send({ reactions: true, partnerLikes: false })
      .expect(200);
    await like(off.partner.token, 'Mia');

    await afterQuietPeriod();

    expect(sent).toEqual([]);
  });

  test('sends to every browser you subscribed and forgets ones that are gone', async () => {
    const { you, partner } = await linkedPair();
    const stale = await subscribe(you.token);
    const fresh = await subscribe(you.token);
    const another = await subscribe(you.token);
    gone.add(stale.endpoint);
    await like(partner.token, 'Nora');

    await afterQuietPeriod();

    expect(sent.map((push) => push.subscription)).toEqual(expect.arrayContaining([fresh, another]));
    expect(sent).toHaveLength(2);
    expect(await listPushSubscriptions(you.id)).toEqual(expect.not.arrayContaining([stale]));
  });
});

describe('reactions', () => {
  test("tells your partner when you think one of their names is cute", async () => {
    const { you, partner } = await linkedPair();
    const subscription = await subscribe(partner.token);
    await like(partner.token, 'Olivia');

    const res = await react(you.token, 'olivia', 'cute');
    await flushPushes();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'Olivia', reaction: 'cute' });
    expect(sent).toEqual([
      {
        subscription,
        payload: {
          title: '🥰 Pat thinks Olivia is cute!',
          body: 'See what Pat thinks of your other names.',
          url: '/matches',
          tag: 'reaction-olivia',
        },
      },
    ]);
  });

  test('notifies again only when the reaction gets stronger', async () => {
    const { you, partner } = await linkedPair();
    await subscribe(partner.token);
    await like(partner.token, 'Olivia');

    for (const reaction of ['cute', 'maybe', 'cute', 'love', 'cute', 'love']) {
      await react(you.token, 'Olivia', reaction).expect(200);
    }
    await request(app).delete('/api/partner/reactions/Olivia').set(auth(you.token)).expect(200);
    await react(you.token, 'Olivia', 'love').expect(200);
    await flushPushes();

    expect(sent.map((push) => push.payload.title)).toEqual([
      '🥰 Pat thinks Olivia is cute!',
      '😍 Pat loves the name Olivia!',
    ]);
  });

  test('"maybe" is never sent', async () => {
    const { you, partner } = await linkedPair();
    await subscribe(partner.token);
    await like(partner.token, 'Olivia');

    await react(you.token, 'Olivia', 'maybe').expect(200);
    await flushPushes();

    expect(sent).toEqual([]);
  });

  test('shows up on Matches for both of you, until it becomes a match', async () => {
    const { you, partner } = await linkedPair();
    await like(partner.token, 'Olivia');
    await react(you.token, 'Olivia', 'love').expect(200);

    const yours = await request(app).get('/api/partner/matches').set(auth(you.token)).expect(200);
    const theirs = await request(app).get('/api/partner/matches').set(auth(partner.token)).expect(200);
    expect(yours.body.reactions).toEqual({ yours: { Olivia: 'love' }, theirs: {} });
    expect(theirs.body.reactions).toEqual({ yours: {}, theirs: { Olivia: 'love' } });

    await like(you.token, 'Olivia');
    const matched = await request(app).get('/api/partner/matches').set(auth(you.token)).expect(200);
    expect(matched.body.reactions).toEqual({ yours: {}, theirs: {} });
  });

  test('respects the "reactions" setting', async () => {
    const { you, partner } = await linkedPair();
    await subscribe(partner.token);
    await like(partner.token, 'Olivia');
    await request(app)
      .put('/api/settings/notifications')
      .set(auth(partner.token))
      .send({ reactions: false, partnerLikes: true })
      .expect(200);

    await react(you.token, 'Olivia', 'love').expect(200);
    await flushPushes();

    expect(sent).toEqual([]);
  });

  test('only works on names in your linked partner\'s visible favorites', async () => {
    const loner = await registerUser('Lee');
    await react(loner.token, 'Olivia', 'love').expect(409);

    const { you, partner } = await linkedPair();
    await react(you.token, 'Olivia', 'love').expect(404);
    await react(you.token, 'Olivia', 'meh').expect(400);

    await like(partner.token, 'Olivia');
    await request(app).put('/api/settings').set(auth(partner.token)).send({ favoritesVisibility: 'private' }).expect(200);
    await react(you.token, 'Olivia', 'love').expect(403);
  });

  test('are cleared when you unlink', async () => {
    const { you, partner } = await linkedPair();
    await like(partner.token, 'Olivia');
    await react(you.token, 'Olivia', 'love').expect(200);

    await request(app).delete('/api/partner').set(auth(you.token)).expect(200);
    const { body } = await request(app).get('/api/partner').set(auth(partner.token)).expect(200);
    await request(app).post('/api/partner').set(auth(you.token)).send({ code: body.inviteCode }).expect(200);

    const res = await request(app).get('/api/partner/matches').set(auth(partner.token)).expect(200);
    expect(res.body.reactions.theirs).toEqual({});
  });
});

describe('notification settings', () => {
  test('are all on by default and can be changed', async () => {
    const { token } = await registerUser('Pat');

    await request(app).get('/api/settings/notifications').set(auth(token)).expect(200, { reactions: true, partnerLikes: true });
    await request(app)
      .put('/api/settings/notifications')
      .set(auth(token))
      .send({ reactions: false, partnerLikes: true })
      .expect(200);
    await request(app).get('/api/settings/notifications').set(auth(token)).expect(200, { reactions: false, partnerLikes: true });
  });

  test('reject anything but true or false', async () => {
    const { token } = await registerUser('Pat');

    await request(app).put('/api/settings/notifications').set(auth(token)).send({ reactions: 'yes', partnerLikes: true }).expect(400);
  });
});
