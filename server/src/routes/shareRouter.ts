import express from 'express';
import type { Request, Response } from 'express';
import { getShareToken, getSharedFavorites, resetShareToken } from '../database/database.ts';
import { authenticateToken } from './authRouter.ts';

interface EndpointDoc {
  method: string;
  path: string;
  requiresAuth: boolean;
  description: string;
  example: string;
  response: unknown;
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;
// The same answer for an unknown token and a page that was made private, so tokens can't be probed.
const NOT_SHARED = { message: "This link isn't shared anymore." };

const shareRouter = Object.assign(express.Router(), {
  docs: [
    {
      method: 'GET',
      path: '/api/share',
      requiresAuth: true,
      description:
        'Get the token for your "anyone with the link" favorites page. The page only works while favoritesVisibility is public.',
      example: `curl localhost:3000/api/share -H 'Authorization: Bearer abc123'`,
      response: { token: 'q3Zk1pV8xYw2LmN0aBcDeF' },
    },
    {
      method: 'POST',
      path: '/api/share/reset',
      requiresAuth: true,
      description: 'Replace your share link with a new one. Links sent before stop working.',
      example: `curl -X POST localhost:3000/api/share/reset -H 'Authorization: Bearer abc123'`,
      response: { token: 'Hj4sT9uWq0eRtYuIoP1aSd' },
    },
    {
      method: 'GET',
      path: '/api/share/:token',
      requiresAuth: false,
      description: "Someone's shared favorites and top picks (first name only). 404 if the link isn't shared.",
      example: `curl localhost:3000/api/share/q3Zk1pV8xYw2LmN0aBcDeF`,
      response: { name: 'Pat', favorites: [{ name: 'Iris', gender: 'girl' }], shortlist: ['Iris'] },
    },
  ] as EndpointDoc[],
});

shareRouter.get('/', authenticateToken, async (req: Request, res: Response) => {
  res.json({ token: await getShareToken(req.user!.id) });
});

shareRouter.post('/reset', authenticateToken, async (req: Request, res: Response) => {
  res.json({ token: await resetShareToken(req.user!.id) });
});

shareRouter.get('/:token', async (req: Request, res: Response) => {
  const token = String(req.params.token);
  const shared = TOKEN_PATTERN.test(token) ? await getSharedFavorites(token) : null;
  if (!shared) {
    res.status(404).json(NOT_SHARED);
    return;
  }
  res.json(shared);
});

export { shareRouter };
