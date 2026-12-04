import { describe, expect, test } from '@jest/globals';
import request from 'supertest';
import app from '../service.ts';

// The database is shared by every test in this file, so each user gets its own email.
async function registerUser(name = 'Pat Smith'): Promise<{ token: string; email: string }> {
  const email = `share-${crypto.randomUUID()}@test.com`;
  const res = await request(app).post('/api/auth').send({ name, email, password: 'secret' }).expect(201);
  return { token: res.body.token, email };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function shareToken(token: string): Promise<string> {
  const res = await request(app).get('/api/share').set(auth(token)).expect(200);
  return res.body.token;
}

async function setVisibility(token: string, favoritesVisibility: string) {
  await request(app).put('/api/settings').set(auth(token)).send({ favoritesVisibility }).expect(200);
}

describe('share links', () => {
  test('gives a stable, unguessable token', async () => {
    const { token } = await registerUser();

    const first = await shareToken(token);
    const second = await shareToken(token);

    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(second).toBe(first);
  });

  test('requires sign-in to get or reset a token', async () => {
    await request(app).get('/api/share').expect(401);
    await request(app).post('/api/share/reset').expect(401);
  });

  test('shows first name, favorites and top picks only while public', async () => {
    const { token, email } = await registerUser('Pat Smith');
    await request(app).post('/api/name').set(auth(token)).send({ name: 'Iris', gender: 'girl' }).expect(201);
    await request(app).post('/api/name').set(auth(token)).send({ name: 'Oliver', gender: 'boy' }).expect(201);
    await request(app).put('/api/name/shortlist').set(auth(token)).send({ names: ['Oliver'] }).expect(200);
    const link = await shareToken(token);

    // The default is partner-only, so the link doesn't work yet.
    await request(app).get(`/api/share/${link}`).expect(404);

    await setVisibility(token, 'public');
    const res = await request(app).get(`/api/share/${link}`).expect(200);
    expect(res.body).toEqual({
      name: 'Pat',
      favorites: [
        { name: 'Iris', gender: 'girl' },
        { name: 'Oliver', gender: 'boy' },
      ],
      shortlist: ['Oliver'],
    });
    expect(JSON.stringify(res.body)).not.toContain(email);

    await setVisibility(token, 'private');
    await request(app).get(`/api/share/${link}`).expect(404);
    await setVisibility(token, 'public');
    await request(app).get(`/api/share/${link}`).expect(200);
  });

  test('reset makes the old link stop working', async () => {
    const { token } = await registerUser();
    await setVisibility(token, 'public');
    const old = await shareToken(token);

    const res = await request(app).post('/api/share/reset').set(auth(token)).expect(200);

    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(res.body.token).not.toBe(old);
    expect(await shareToken(token)).toBe(res.body.token);
    await request(app).get(`/api/share/${old}`).expect(404);
    await request(app).get(`/api/share/${res.body.token}`).expect(200);
  });

  test('unknown and malformed tokens are not found', async () => {
    const unknown = await request(app).get('/api/share/AAAAAAAAAAAAAAAAAAAAAA').expect(404);
    expect(unknown.body.message).toBe("This link isn't shared anymore.");
    await request(app).get('/api/share/not-a-token').expect(404);
  });
});
