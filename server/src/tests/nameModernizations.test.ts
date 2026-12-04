import { afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';
import type { NameModernization } from 'shared';
import app from '../service.ts';
import { getCachedModernizations } from '../database/database.ts';
import { cleanModernizations, getNameModernizations, setModernizationLookup } from '../nameModernizations.ts';
import type { ModernizationLookup } from '../nameModernizations.ts';

// The database is shared by every test in this file, so each user gets its own email
// and each test uses names no other test modernizes.
async function registerUser(): Promise<string> {
  const res = await request(app)
    .post('/api/auth')
    .send({ name: 'Pat', email: `pat-${crypto.randomUUID()}@test.com`, password: 'secret' })
    .expect(201);
  return res.body.token;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const ANSWER: NameModernization[] = [
  { name: 'Millie', reason: 'A short form of Mildred.' },
  { name: 'Mila', reason: 'Keeps the "Mil" sound.' },
  { name: 'Milla', reason: 'A sleek respelling.' },
];

/** A fake Claude that answers every name the same way and counts the calls. */
function fakeLookup(answer: NameModernization[] = ANSWER) {
  const lookup = jest.fn<ModernizationLookup>(async () => answer);
  setModernizationLookup(lookup);
  return lookup;
}

function modernizations(token: string, name: string) {
  return request(app).get(`/api/name/modernizations/${encodeURIComponent(name)}`).set(auth(token));
}

afterEach(() => {
  setModernizationLookup(null);
  jest.restoreAllMocks();
  delete process.env.ANTHROPIC_API_KEY;
});

describe('cleanModernizations', () => {
  test('drops the original, duplicates, non-names and empty reasons, and keeps at most three', () => {
    const cleaned = cleanModernizations('Mildred', [
      { name: 'mildred', reason: 'Same name.' },
      { name: ' Millie ', reason: ' Short form. ' },
      { name: 'MILLIE', reason: 'Duplicate.' },
      { name: 'R2D2', reason: 'Not a name.' },
      { name: 'Mila', reason: '' },
      { name: 'Milla', reason: 'Respelling.' },
      { name: 'Dree', reason: 'Ending.' },
      { name: 'Mimi', reason: 'One too many.' },
    ]);
    expect(cleaned).toEqual([
      { name: 'Millie', reason: 'Short form.' },
      { name: 'Milla', reason: 'Respelling.' },
      { name: 'Dree', reason: 'Ending.' },
    ]);
  });

  test('returns nothing for an answer that is not a list', () => {
    expect(cleanModernizations('Mildred', { name: 'Millie' })).toEqual([]);
    expect(cleanModernizations('Mildred', null)).toEqual([]);
  });
});

describe('GET /api/name/modernizations/:name', () => {
  test('asks once, saves the answer, then answers from the database', async () => {
    const token = await registerUser();
    const lookup = fakeLookup();

    const first = await modernizations(token, 'Mildred').expect(200);
    const second = await modernizations(token, 'mildred').expect(200);

    expect(first.body).toEqual({ modernizations: ANSWER });
    expect(second.body).toEqual(first.body);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await getCachedModernizations('Mildred')).toEqual(ANSWER);
  });

  test('asks only once when several requests for a new name arrive together', async () => {
    const lookup = fakeLookup();

    const results = await Promise.all([
      getNameModernizations('Gertrude'),
      getNameModernizations('Gertrude'),
      getNameModernizations('gertrude'),
    ]);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r?.length === 3)).toBe(true);
  });

  test('rejects something that is not a first name without asking', async () => {
    const token = await registerUser();
    const lookup = fakeLookup();

    await modernizations(token, 'R2D2').expect(400);
    expect(lookup).not.toHaveBeenCalled();
  });

  test('is 404 when no API key is set', async () => {
    const token = await registerUser();

    const res = await modernizations(token, 'Eustace');

    expect(res.status).toBe(404);
  });

  test('is 503 and saves nothing when the lookup fails', async () => {
    const token = await registerUser();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    setModernizationLookup(async () => {
      throw new Error('Claude is down');
    });

    await modernizations(token, 'Bertram').expect(503);
    expect(await getCachedModernizations('Bertram')).toBeNull();
  });

  test('is 503 and saves nothing when the answer has no usable names', async () => {
    const token = await registerUser();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    fakeLookup([{ name: 'Winifred', reason: 'The same name.' }]);

    await modernizations(token, 'Winifred').expect(503);
    expect(await getCachedModernizations('Winifred')).toBeNull();
  });

  test('requires sign-in', async () => {
    await request(app).get('/api/name/modernizations/Mildred').expect(401);
  });
});
