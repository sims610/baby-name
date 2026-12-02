import express from 'express';
import type { Request, Response } from 'express';
import type { FavoritesVisibility, NotificationPreferences } from 'shared';
import {
  getNotificationPreferences,
  getVisibility,
  setNotificationPreferences,
  setVisibility,
} from '../database/database.ts';
import { authenticateToken } from './authRouter.ts';

interface EndpointDoc {
  method: string;
  path: string;
  requiresAuth: boolean;
  description: string;
  example: string;
  response: unknown;
}

const VISIBILITIES: FavoritesVisibility[] = ['private', 'partner', 'public'];

const settingsRouter = Object.assign(express.Router(), {
  docs: [
    {
      method: 'GET',
      path: '/api/settings',
      requiresAuth: true,
      description: 'Get your account settings',
      example: `curl localhost:3000/api/settings -H 'Authorization: Bearer abc123'`,
      response: { favoritesVisibility: 'partner' },
    },
    {
      method: 'PUT',
      path: '/api/settings',
      requiresAuth: true,
      description:
        'Choose who can see your favorites: private (only you), partner (your linked partner), or public. "private" hides them from Matches too.',
      example: `curl -X PUT localhost:3000/api/settings -H 'Content-Type: application/json' -H 'Authorization: Bearer abc123' -d '{"favoritesVisibility":"private"}'`,
      response: { favoritesVisibility: 'private' },
    },
    {
      method: 'GET',
      path: '/api/settings/notifications',
      requiresAuth: true,
      description: 'Which partner notifications you get (all on unless you turned them off)',
      example: `curl localhost:3000/api/settings/notifications -H 'Authorization: Bearer abc123'`,
      response: { reactions: true, partnerLikes: true },
    },
    {
      method: 'PUT',
      path: '/api/settings/notifications',
      requiresAuth: true,
      description:
        'Choose partner notifications: reactions (your partner reacts to your names) and partnerLikes (a summary after your partner likes new names, including new matches)',
      example: `curl -X PUT localhost:3000/api/settings/notifications -H 'Content-Type: application/json' -H 'Authorization: Bearer abc123' -d '{"reactions":true,"partnerLikes":false}'`,
      response: { reactions: true, partnerLikes: false },
    },
  ] as EndpointDoc[],
});

settingsRouter.get('/', authenticateToken, async (req: Request, res: Response) => {
  res.json({ favoritesVisibility: await getVisibility(req.user!.id) });
});

settingsRouter.put('/', authenticateToken, async (req: Request, res: Response) => {
  const { favoritesVisibility } = req.body ?? {};
  if (!VISIBILITIES.includes(favoritesVisibility)) {
    res.status(400).json({ message: `favoritesVisibility must be one of ${VISIBILITIES.join(', ')}` });
    return;
  }
  await setVisibility(req.user!.id, favoritesVisibility);
  res.json({ favoritesVisibility });
});

settingsRouter.get('/notifications', authenticateToken, async (req: Request, res: Response) => {
  res.json(await getNotificationPreferences(req.user!.id));
});

settingsRouter.put('/notifications', authenticateToken, async (req: Request, res: Response) => {
  const { reactions, partnerLikes } = req.body ?? {};
  if (typeof reactions !== 'boolean' || typeof partnerLikes !== 'boolean') {
    res.status(400).json({ message: 'reactions and partnerLikes must be true or false' });
    return;
  }
  const prefs: NotificationPreferences = { reactions, partnerLikes };
  await setNotificationPreferences(req.user!.id, prefs);
  res.json(prefs);
});

export { settingsRouter };
