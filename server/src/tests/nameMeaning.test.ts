import { afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';
import type { BabyName, GedcomAncestor } from 'shared';
import app from '../service.ts';
import { getCachedMeanings } from '../database/database.ts';
import { nameInfo } from '../database/nameInfo.ts';
import { getNameMeaning, normalizeName, setMeaningLookup } from '../nameMeaning.ts';
import type { MeaningLookup } from '../nameMeaning.ts';

// The database is shared by every test in this file, so each user gets its own email
// and each test uses names no other test looks up.
async function registerUser(name = 'Pat'): Promise<string> {
  const email = `${name.toLowerCase()}-${crypto.randomUUID()}@test.com`;
  const res = await request(app).post('/api/auth').send({ name, email, password: 'secret' }).expect(201);
  return res.body.token;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** A fake Gemini that answers every name the same way and counts the calls. */
function fakeLookup(answer = { origin: 'Hebrew', meaning: 'A made-up meaning for tests.' }) {
  const lookup = jest.fn<MeaningLookup>(async () => answer);
  setMeaningLookup(lookup);
  return lookup;
}

function info(token: string, name: string) {
  return request(app).get(`/api/name/info/${encodeURIComponent(name)}`).set(auth(token));
}

afterEach(() => {
  setMeaningLookup(null);
  jest.restoreAllMocks();
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_MODEL;
});

describe('normalizeName', () => {
  test('tidies spaces and keeps letters, accents, hyphens and apostrophes', () => {
    expect(normalizeName('  Mary   Ann ')).toBe('Mary Ann');
    expect(normalizeName('Zoë')).toBe('Zoë');
    expect(normalizeName("O'Neil-Ray")).toBe("O'Neil-Ray");
  });

  test('rejects empty, too long, and non-name input', () => {
    expect(normalizeName('   ')).toBeNull();
    expect(normalizeName('a'.repeat(51))).toBeNull();
    expect(normalizeName('R2D2')).toBeNull();
    expect(normalizeName('<script>')).toBeNull();
  });
});

describe('GET /api/name/info/:name with lookups', () => {
  test('looks up a new name once, saves it, then answers from the database', async () => {
    const token = await registerUser();
    const lookup = fakeLookup();

    const first = await info(token, 'Thaddeus').expect(200);
    const second = await info(token, 'thaddeus').expect(200);

    expect(first.body).toEqual({ name: 'Thaddeus', origin: 'Hebrew', meaning: 'A made-up meaning for tests.' });
    expect(second.body).toEqual(first.body);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect((await getCachedMeanings(['Thaddeus'])).get('thaddeus')).toEqual(first.body);
  });

  test('asks only once when several requests for a new name arrive together', async () => {
    const lookup = fakeLookup();

    const results = await Promise.all([getNameMeaning('Ottoline'), getNameMeaning('Ottoline'), getNameMeaning('ottoline')]);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r?.origin === 'Hebrew')).toBe(true);
  });

  test('never looks up the built-in names', async () => {
    const token = await registerUser();
    const lookup = fakeLookup();

    const res = await info(token, 'hazel').expect(200);

    expect(res.body).toEqual({ name: 'Hazel', ...nameInfo.Hazel });
    expect(lookup).not.toHaveBeenCalled();
  });

  test('a corrected meaning in the built-in list wins, without a lookup', async () => {
    const token = await registerUser();
    const lookup = fakeLookup();

    const res = await info(token, 'nwannediya').expect(200);

    expect(res.body).toEqual({ name: 'Nwannediya', ...nameInfo.Nwannediya });
    expect(res.body.meaning).toContain("her husband's sibling");
    expect(lookup).not.toHaveBeenCalled();
  });

  test('is 404 without a lookup configured, as before', async () => {
    const token = await registerUser();

    await info(token, 'Philippa').expect(404);
  });

  test('is 503 and saves nothing when the lookup fails, so a later try can work', async () => {
    const token = await registerUser();
    setMeaningLookup(async () => {
      throw new Error('429 Too Many Requests');
    });

    await info(token, 'Leopold').expect(503);
    expect((await getCachedMeanings(['Leopold'])).size).toBe(0);

    fakeLookup();
    await info(token, 'Leopold').expect(200);
  });

  test('saves names nobody knows, answers 404, and does not ask again', async () => {
    const token = await registerUser();
    const lookup = fakeLookup({ origin: 'Unknown', meaning: 'Unknown' });

    await info(token, 'Zzyzxa').expect(404);
    await info(token, 'Zzyzxa').expect(404);

    expect(lookup).toHaveBeenCalledTimes(1);
  });

  test('is 400 for something that is not a name, without a lookup', async () => {
    const token = await registerUser();
    const lookup = fakeLookup();

    await info(token, 'R2D2').expect(400);

    expect(lookup).not.toHaveBeenCalled();
  });

  test('rejects an answer missing a field without saving it', async () => {
    const token = await registerUser();
    setMeaningLookup(async () => ({ origin: 'Latin' }) as { origin: string; meaning: string });

    await info(token, 'Cornelius').expect(503);

    expect((await getCachedMeanings(['Cornelius'])).size).toBe(0);
  });
});

describe('the Gemini request', () => {
  test('sends the key and reads the JSON answer', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        candidates: [{ content: { parts: [{ text: '{"origin":"Greek","meaning":"Lover of horses."}' }] } }],
      }),
    );

    const result = await getNameMeaning('Philippus');

    expect(result).toEqual({ name: 'Philippus', origin: 'Greek', meaning: 'Lover of horses.' });
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/models/gemini-3.5-flash-lite:generateContent');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
  });

  test('GEMINI_MODEL picks another model', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.GEMINI_MODEL = 'gemini-next';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ candidates: [{ content: { parts: [{ text: '{"origin":"Latin","meaning":"Light."}' }] } }] }),
    );

    await getNameMeaning('Lucinda');

    expect(fetchSpy.mock.calls[0][0]).toContain('/models/gemini-next:generateContent');
  });

  test('a 429 from Gemini saves nothing', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('slow down', { status: 429 }));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(getNameMeaning('Bartholomew')).rejects.toThrow();
    expect((await getCachedMeanings(['Bartholomew'])).size).toBe(0);
  });
});

describe('saved meanings in lists and search', () => {
  const ancestors: GedcomAncestor[] = [{ firstName: 'Eudora', lastName: 'Smith', gender: 'Female', degrees: 2 }];

  test('family-tree names show a saved meaning instead of "Unknown"', async () => {
    const token = await registerUser();
    await request(app).post('/api/gedcom').set(auth(token)).send({ fileName: 'family.ged', ancestors }).expect(200);

    const before = await request(app).get('/api/name/list?source=wikitree').set(auth(token)).expect(200);
    expect(before.body.names).toEqual([{ name: 'Eudora', gender: 'girl', origin: 'Unknown', meaning: 'Unknown' }]);

    fakeLookup({ origin: 'Greek', meaning: 'Good gift.' });
    await info(token, 'Eudora').expect(200);
    setMeaningLookup(null);

    const expected: BabyName = { name: 'Eudora', gender: 'girl', origin: 'Greek', meaning: 'Good gift.' };
    const list = await request(app).get('/api/name/list?source=wikitree').set(auth(token)).expect(200);
    const page = await request(app).get('/api/name/list?source=wikitree&limit=10').set(auth(token)).expect(200);
    const random = await request(app).get('/api/name?source=wikitree').set(auth(token)).expect(200);
    const search = await request(app).get('/api/name/search?q=eudo').set(auth(token)).expect(200);
    expect(list.body.names).toEqual([expected]);
    expect(page.body.names).toEqual([expected]);
    expect(random.body).toEqual(expected);
    expect(search.body.names).toEqual([expected]);
  });
});
