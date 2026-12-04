import { afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';
import app from '../service.ts';
import { fakeAncestry, fakePartnerAncestry } from '../database/fakeData.ts';
import { nameInfo } from '../database/nameInfo.ts';

// Names the endpoint can return: first names of the ancestors, skipping the user themself (ascendancy number 1).
const ancestors = fakeAncestry.persons.filter((p) => p.display.ascendancyNumber !== '1');
const firstName = (fullName: string) => fullName.split(' ')[0];
const boyNames = ancestors.filter((p) => p.display.gender === 'Male').map((p) => firstName(p.display.name));
const girlNames = ancestors.filter((p) => p.display.gender === 'Female').map((p) => firstName(p.display.name));

// The name is random, so each test asks several times instead of trusting a single pick.
const TRIES = 20;

// The database is shared by every test in this file, so each user gets its own email.
async function registerUser(): Promise<string> {
  const res = await request(app)
    .post('/api/auth')
    .send({ name: 'Pat', email: `pat-${crypto.randomUUID()}@test.com`, password: 'secret' })
    .expect(201);
  return res.body.token;
}

describe('GET /api/name (generate a name)', () => {
  test('returns a boy name when gender=boy', async () => {
    const token = await registerUser();

    for (let i = 0; i < TRIES; i++) {
      const res = await request(app).get('/api/name?gender=boy').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.gender).toBe('boy');
      expect(boyNames).toContain(res.body.name);
    }
  });

  test('returns a girl name when gender=girl', async () => {
    const token = await registerUser();

    for (let i = 0; i < TRIES; i++) {
      const res = await request(app).get('/api/name?gender=girl').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.gender).toBe('girl');
      expect(girlNames).toContain(res.body.name);
    }
  });

  test('includes the origin and meaning of the name', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      name: res.body.name,
      gender: res.body.gender,
      ...nameInfo[res.body.name],
    });
  });
});

describe('GET /api/name/list (list names)', () => {
  test('returns every girl name once when gender=girl', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/list?gender=girl').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.names.map((n: { name: string }) => n.name).sort()).toEqual([...new Set(girlNames)].sort());
    for (const n of res.body.names) {
      expect(n).toEqual({ name: n.name, gender: 'girl', ...nameInfo[n.name] });
    }
  });

  test('returns boys and girls when gender is omitted', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/list').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.names).toHaveLength(new Set([...boyNames, ...girlNames]).size);
  });

  test('rejects an unknown gender', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/list?gender=other').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
  });
});

describe('POST /api/name (save a favorite)', () => {
  test('saves the name to the user\'s favorites', async () => {
    const token = await registerUser();

    const res = await request(app)
      .post('/api/name')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Hazel', gender: 'girl' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ favorites: [{ name: 'Hazel', gender: 'girl' }] });

    // Confirm it was stored, not just echoed back.
    const list = await request(app).get('/api/name/favorites').set('Authorization', `Bearer ${token}`);
    expect(list.body).toEqual({ favorites: [{ name: 'Hazel', gender: 'girl' }] });
  });

  test('rejects a name that is already in the user\'s favorites', async () => {
    const token = await registerUser();
    await request(app)
      .post('/api/name')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Hazel', gender: 'girl' })
      .expect(201);

    const res = await request(app)
      .post('/api/name')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Hazel', gender: 'girl' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'name already in favorites' });

    // The duplicate must not have been added.
    const list = await request(app).get('/api/name/favorites').set('Authorization', `Bearer ${token}`);
    expect(list.body).toEqual({ favorites: [{ name: 'Hazel', gender: 'girl' }] });
  });

  test('remembers which name a modern version was saved from', async () => {
    const token = await registerUser();

    await request(app)
      .post('/api/name')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Millie', gender: 'girl', variantOf: ' Mildred ' })
      .expect(201);

    const list = await request(app).get('/api/name/favorites').set('Authorization', `Bearer ${token}`);
    expect(list.body).toEqual({ favorites: [{ name: 'Millie', gender: 'girl', variantOf: 'Mildred' }] });
  });

  test('rejects a variantOf that is not a first name', async () => {
    const token = await registerUser();

    for (const variantOf of ['', 'R2D2', 42]) {
      const res = await request(app)
        .post('/api/name')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Millie', variantOf });
      expect(res.status).toBe(400);
    }
    const list = await request(app).get('/api/name/favorites').set('Authorization', `Bearer ${token}`);
    expect(list.body).toEqual({ favorites: [] });
  });
});

describe('GET /api/name/favorites (list favorites)', () => {
  test('returns only the signed-in user\'s favorites', async () => {
    const alice = await registerUser();
    const bob = await registerUser();
    const save = (token: string, favorite: { name: string; gender: string }) =>
      request(app).post('/api/name').set('Authorization', `Bearer ${token}`).send(favorite).expect(201);

    await save(alice, { name: 'Hazel', gender: 'girl' });
    await save(bob, { name: 'Clara', gender: 'girl' });
    await save(alice, { name: 'Oliver', gender: 'boy' });

    const aliceList = await request(app).get('/api/name/favorites').set('Authorization', `Bearer ${alice}`);
    const bobList = await request(app).get('/api/name/favorites').set('Authorization', `Bearer ${bob}`);

    expect(aliceList.status).toBe(200);
    expect(aliceList.body).toEqual({
      favorites: [
        { name: 'Hazel', gender: 'girl' },
        { name: 'Oliver', gender: 'boy' },
      ],
    });
    expect(bobList.status).toBe(200);
    expect(bobList.body).toEqual({ favorites: [{ name: 'Clara', gender: 'girl' }] });
  });
});

describe('demo mode with a linked partner', () => {
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function linkedUser(): Promise<string> {
    const you = await registerUser();
    const partner = await registerUser();
    const invite = await request(app).get('/api/partner').set(auth(partner)).expect(200);
    await request(app).post('/api/partner').set(auth(you)).send({ code: invite.body.inviteCode }).expect(200);
    return you;
  }

  test('mixes in the sample partner tree, marking which tree each name came from', async () => {
    const you = await linkedUser();

    const res = await request(app).get('/api/name/list?source=demo').set(auth(you)).expect(200);

    const trees = Object.fromEntries(res.body.names.map((n: { name: string; tree?: string }) => [n.name, n.tree]));
    expect(trees.Maeve).toBe('partner');
    expect(trees.Henry).toBe('both');
    expect(trees.Hazel).toBeUndefined();
    // Every name in either sample tree has a meaning, so no card says "Unknown".
    const partnerNames = fakePartnerAncestry.persons.filter((p) => p.display.ascendancyNumber !== '1');
    expect(res.body.names).toHaveLength(new Set([...ancestors, ...partnerNames].map((p) => firstName(p.display.name))).size);
    expect(res.body.names.every((n: { origin: string }) => n.origin !== 'Unknown')).toBe(true);
  });

  test("lists the partner's sample ancestors as roots", async () => {
    const you = await linkedUser();

    const res = await request(app).get('/api/name/roots/Henry?source=demo').set(auth(you)).expect(200);

    expect(res.body.roots).toEqual([
      { fullName: 'Henry Smith', relation: 'grandfather', birthYear: 1931 },
      { fullName: 'Henry Doyle', relation: 'great-grandfather', birthYear: 1905, fromPartner: true },
    ]);
  });
});

describe('GET /api/name/list?source=wikitree (names from the WikiTree tree)', () => {
  // Stands in for api.wikitree.com: each call returns the next queued response.
  function mockWikiTree(...bodies: unknown[]) {
    const fetchMock = jest.spyOn(globalThis, 'fetch');
    for (const body of bodies) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify(body), {
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'wikidb_wtb__session=abc; path=/' },
        }),
      );
    }
    return fetchMock;
  }

  // A getPeople response: the member (Degrees 0) plus the given ancestors.
  function people(...ancestors: { FirstName: string; Gender: string; Degrees?: number }[]) {
    const byId: Record<string, unknown> = { 1: { Id: 1, FirstName: 'Jordan', Gender: 'Male', Meta: { Degrees: 0 } } };
    ancestors.forEach(({ FirstName, Gender, Degrees = 1 }, i) => {
      byId[i + 2] = { Id: i + 2, FirstName, Gender, Meta: { Degrees } };
    });
    return [{ status: '', people: byId }];
  }

  async function connectWikiTree(token: string) {
    mockWikiTree({ clientLogin: { result: 'Success', userid: 42, username: 'Smith-1' } });
    await request(app)
      .post('/api/wikitree/login')
      .set('Authorization', `Bearer ${token}`)
      .send({ authcode: 'code123' })
      .expect(200);
  }

  const listWikiTree = (token: string, query = '') =>
    request(app).get(`/api/name/list?source=wikitree${query}`).set('Authorization', `Bearer ${token}`);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('returns the cleaned names from the tree, skipping the member', async () => {
    const token = await registerUser();
    await connectWikiTree(token);
    const fetchMock = mockWikiTree(
      people({ FirstName: 'WILLIAM', Gender: 'Male' }, { FirstName: 'Virginia', Gender: 'Female' }, { FirstName: 'Unknown', Gender: 'Female' }),
    );

    const res = await listWikiTree(token);

    expect(res.status).toBe(200);
    expect(res.body.names.map((n: { name: string }) => n.name).sort()).toEqual(['Virginia', 'William']);
    const sent = fetchMock.mock.lastCall![1]!.body as URLSearchParams;
    expect(sent.get('action')).toBe('getPeople');
    expect(sent.get('keys')).toBe('Smith-1');
    expect(sent.get('ancestors')).toBe('10');
  });

  test('filters by gender', async () => {
    const token = await registerUser();
    await connectWikiTree(token);
    mockWikiTree(people({ FirstName: 'William', Gender: 'Male' }, { FirstName: 'Virginia', Gender: 'Female' }));

    const res = await listWikiTree(token, '&gender=girl');

    expect(res.body.names).toEqual([{ name: 'Virginia', gender: 'girl', origin: 'Unknown', meaning: 'Unknown' }]);
  });

  test('fetches the tree once and reuses it', async () => {
    const token = await registerUser();
    await connectWikiTree(token);
    const fetchMock = mockWikiTree(people({ FirstName: 'William', Gender: 'Male' }));
    const callsBefore = fetchMock.mock.calls.length;

    await listWikiTree(token).expect(200);
    const again = await listWikiTree(token);

    expect(again.body.names.map((n: { name: string }) => n.name)).toEqual(['William']);
    expect(fetchMock.mock.calls.length - callsBefore).toBe(1);
  });

  test('asks for the next page when a page comes back full', async () => {
    const token = await registerUser();
    await connectWikiTree(token);
    const fullPage = people(...Array.from({ length: 1000 }, () => ({ FirstName: 'William', Gender: 'Male' })));
    const fetchMock = mockWikiTree(fullPage, people({ FirstName: 'Virginia', Gender: 'Female' }));

    const res = await listWikiTree(token);

    expect(res.status).toBe(200);
    expect((fetchMock.mock.lastCall![1]!.body as URLSearchParams).get('start')).toBe('1000');
  });

  test('requires a WikiTree sign-in', async () => {
    const token = await registerUser();

    const res = await listWikiTree(token);

    expect(res.status).toBe(403);
  });

  test('reports when WikiTree fails', async () => {
    const token = await registerUser();
    await connectWikiTree(token);
    mockWikiTree([{ status: 'Illegal key' }]);

    const res = await listWikiTree(token);

    expect(res.status).toBe(502);
  });

  test('explains when WikiTree has not indexed a new tree yet', async () => {
    const token = await registerUser();
    await connectWikiTree(token);
    mockWikiTree([{ status: 'Error querying CF', people: [] }]);

    const res = await listWikiTree(token);

    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/still setting up your family tree/);
  });

  describe("a linked partner's tree", () => {
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

    async function linkPartners(you: string, partner: string) {
      const invite = await request(app).get('/api/partner').set(auth(partner)).expect(200);
      await request(app).post('/api/partner').set(auth(you)).send({ code: invite.body.inviteCode }).expect(200);
    }

    // Two linked users, each signed in to WikiTree with their tree's names already saved.
    async function linkedPairWithTrees() {
      const you = await registerUser();
      const partner = await registerUser();
      await linkPartners(you, partner);
      await connectWikiTree(partner);
      mockWikiTree(people({ FirstName: 'Hazel', Gender: 'Female', Degrees: 2 }, { FirstName: 'Otto', Gender: 'Male' }));
      await listWikiTree(partner).expect(200);
      await connectWikiTree(you);
      mockWikiTree(people({ FirstName: 'Hazel', Gender: 'Female' }, { FirstName: 'William', Gender: 'Male' }));
      // Fetch now, so no queued WikiTree response is left for a later call to pick up by mistake.
      await listWikiTree(you).expect(200);
      return { you, partner };
    }

    test('mixes in their names, marking which tree each came from', async () => {
      const { you } = await linkedPairWithTrees();

      const res = await listWikiTree(you).expect(200);

      const trees = Object.fromEntries(res.body.names.map((n: { name: string; tree?: string }) => [n.name, n.tree]));
      expect(trees).toEqual({ Hazel: 'both', Otto: 'partner', William: undefined });
    });

    test("keeps their names after their WikiTree sign-in expires", async () => {
      const { you, partner } = await linkedPairWithTrees();
      // WikiTree says the partner's cookies are no longer signed in.
      mockWikiTree({ clientLogin: { result: 'error' } });
      await request(app).get('/api/wikitree/session').set(auth(partner)).expect(200, { user: null });

      const res = await listWikiTree(you).expect(200);

      expect(res.body.names.map((n: { name: string }) => n.name)).toContain('Otto');
    });

    test('drops their names when they sign out of WikiTree', async () => {
      const { you, partner } = await linkedPairWithTrees();
      mockWikiTree({ clientLogin: { result: 'Success' } });
      await request(app).delete('/api/wikitree/session').set(auth(partner)).expect(200);

      const res = await listWikiTree(you).expect(200);

      expect(res.body.names.map((n: { name: string }) => n.name).sort()).toEqual(['Hazel', 'William']);
    });

    test('lists their ancestors as roots, marked fromPartner', async () => {
      const { you } = await linkedPairWithTrees();

      const res = await request(app).get('/api/name/roots/Hazel?source=wikitree').set(auth(you)).expect(200);

      expect(res.body.roots).toEqual([
        { fullName: 'Hazel', relation: 'mother' },
        { fullName: 'Hazel', relation: 'grandmother', fromPartner: true },
      ]);
    });

    test('search marks names from their tree', async () => {
      const { you } = await linkedPairWithTrees();

      const res = await request(app).get('/api/name/search?q=otto').set(auth(you)).expect(200);

      expect(res.body.names).toEqual([expect.objectContaining({ name: 'Otto', tree: 'partner' })]);
    });
  });

  test('rejects an unknown source', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/list?source=other').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
  });
});

describe('favorites and shortlist', () => {
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function userWithFavorites(...names: string[]) {
    const token = await registerUser();
    for (const name of names) {
      await request(app).post('/api/name').set(auth(token)).send({ name, gender: 'girl' }).expect(201);
    }
    return token;
  }

  test('DELETE /api/name/favorites/:name removes the favorite and its shortlist spot', async () => {
    const token = await userWithFavorites('Hazel', 'Clara');
    await request(app).put('/api/name/shortlist').set(auth(token)).send({ names: ['Hazel', 'Clara'] }).expect(200);

    const res = await request(app).delete('/api/name/favorites/hazel').set(auth(token));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ favorites: [{ name: 'Clara', gender: 'girl' }] });
    const shortlist = await request(app).get('/api/name/shortlist').set(auth(token));
    expect(shortlist.body).toEqual({ shortlist: ['Clara'] });
  });

  test('DELETE /api/name/favorites/:name is 404 for a name that was not saved', async () => {
    const token = await registerUser();

    const res = await request(app).delete('/api/name/favorites/Hazel').set(auth(token));

    expect(res.status).toBe(404);
  });

  test('PUT /api/name/shortlist keeps the order and the saved spelling', async () => {
    const token = await userWithFavorites('Hazel', 'Clara', 'Rose');

    const res = await request(app).put('/api/name/shortlist').set(auth(token)).send({ names: ['rose', 'Hazel'] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ shortlist: ['Rose', 'Hazel'] });
  });

  test('PUT /api/name/shortlist rejects more than three, non-favorites and repeats', async () => {
    const token = await userWithFavorites('Hazel', 'Clara', 'Rose', 'Opal');
    const put = (names: unknown) => request(app).put('/api/name/shortlist').set(auth(token)).send({ names });

    expect((await put(['Hazel', 'Clara', 'Rose', 'Opal'])).status).toBe(400);
    expect((await put(['Violet'])).status).toBe(400);
    expect((await put(['Hazel', 'hazel'])).status).toBe(400);
    expect((await put('Hazel')).status).toBe(400);
  });

});

describe('GET /api/name/info/:name and /api/name/search', () => {
  test('returns the origin and meaning, ignoring case', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/info/hazel').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'Hazel', ...nameInfo.Hazel });
  });

  test('is 404 for a name we know nothing about', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/info/Zzyzx').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
  });

  test('search lists names starting with the query first', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/search?q=ar').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const names = res.body.names.map((n: { name: string }) => n.name);
    expect(names[0]).toBe('Arthur');
    expect(names).toContain('Margaret');
    expect(names.every((n: string) => n.toLowerCase().includes('ar'))).toBe(true);
  });

  test('search requires a query', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/search?q=').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
  });
});

describe('GET /api/name/roots/:name', () => {
  test('lists the ancestors who had the name in the demo tree', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/roots/hazel?source=demo').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ roots: [{ fullName: 'Hazel Morgan', relation: 'great-grandmother', birthYear: 1903 }] });
  });

  test('is empty for a name nobody in the tree had', async () => {
    const token = await registerUser();

    const res = await request(app).get('/api/name/roots/Zelda?source=demo').set('Authorization', `Bearer ${token}`);

    expect(res.body).toEqual({ roots: [] });
  });
});
