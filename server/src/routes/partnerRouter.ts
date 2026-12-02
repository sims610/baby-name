import express from 'express';
import type { Request, Response } from 'express';
import type { NameReaction } from 'shared';
import {
  comparePartnerFavorites,
  getInviteCode,
  getPartner,
  linkPartner,
  setReaction,
  unlinkPartner,
} from '../database/database.ts';
import { notifyPartnerOfReaction } from '../push.ts';
import { authenticateToken } from './authRouter.ts';

interface EndpointDoc {
  method: string;
  path: string;
  requiresAuth: boolean;
  description: string;
  example: string;
  response: unknown;
}

const partnerRouter = Object.assign(express.Router(), {
  docs: [
    {
      method: 'GET',
      path: '/api/partner',
      requiresAuth: true,
      description: 'Get your linked partner (or null) and the invite code to share with them',
      example: `curl localhost:3000/api/partner -H 'Authorization: Bearer abc123'`,
      response: { partner: { name: 'Daniel', email: 'test2@gmail.com' }, inviteCode: 'K7MPQ2' },
    },
    {
      method: 'POST',
      path: '/api/partner',
      requiresAuth: true,
      description: "Link with your partner using their invite code",
      example: `curl -X POST localhost:3000/api/partner -H 'Content-Type: application/json' -H 'Authorization: Bearer abc123' -d '{"code":"K7MPQ2"}'`,
      response: { partner: { name: 'Daniel', email: 'test2@gmail.com' } },
    },
    {
      method: 'DELETE',
      path: '/api/partner',
      requiresAuth: true,
      description: 'Unlink from your partner',
      example: `curl -X DELETE localhost:3000/api/partner -H 'Authorization: Bearer abc123'`,
      response: { partner: null },
    },
    {
      method: 'GET',
      path: '/api/partner/matches',
      requiresAuth: true,
      description: "Compare your favorites with your partner's: names you both like, and names only one of you likes",
      example: `curl localhost:3000/api/partner/matches -H 'Authorization: Bearer abc123'`,
      response: {
        partner: { name: 'Daniel', email: 'test2@gmail.com' },
        shared: true,
        matches: [{ name: 'Hazel', gender: 'girl' }],
        onlyYou: [{ name: 'Oliver', gender: 'boy' }],
        onlyPartner: [{ name: 'Rose', gender: 'girl' }],
        reactions: { yours: { Rose: 'cute' }, theirs: { Oliver: 'love' } },
      },
    },
    {
      method: 'PUT',
      path: '/api/partner/reactions/:name',
      requiresAuth: true,
      description:
        "React to a name only your partner liked: love, cute or maybe. Love and cute send your partner a notification (once per name).",
      example: `curl -X PUT localhost:3000/api/partner/reactions/Rose -H 'Content-Type: application/json' -H 'Authorization: Bearer abc123' -d '{"reaction":"cute"}'`,
      response: { name: 'Rose', reaction: 'cute' },
    },
    {
      method: 'DELETE',
      path: '/api/partner/reactions/:name',
      requiresAuth: true,
      description: 'Take back your reaction to a name',
      example: `curl -X DELETE localhost:3000/api/partner/reactions/Rose -H 'Authorization: Bearer abc123'`,
      response: { name: 'Rose', reaction: null },
    },
  ] as EndpointDoc[],
});

// get partner and invite code
partnerRouter.get('/', authenticateToken, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  res.json({ partner: await getPartner(userId), inviteCode: await getInviteCode(userId) });
});

// link with a partner
partnerRouter.post('/', authenticateToken, async (req: Request, res: Response) => {
  const { code } = req.body ?? {};
  if (typeof code !== 'string' || code.trim().length === 0 || code.length > 20) {
    res.status(400).json({ message: 'code is required' });
    return;
  }
  const result = await linkPartner(req.user!.id, code);
  if ('error' in result) {
    res.status(result.status).json({ message: result.error });
    return;
  }
  res.json(result);
});

// unlink
partnerRouter.delete('/', authenticateToken, async (req: Request, res: Response) => {
  await unlinkPartner(req.user!.id);
  res.json({ partner: null });
});

// compare favorites
partnerRouter.get('/matches', authenticateToken, async (req: Request, res: Response) => {
  const result = await comparePartnerFavorites(req.user!.id);
  if (!result) {
    res.status(404).json({ message: 'Link with a partner to see your matches' });
    return;
  }
  res.json(result);
});

const REACTIONS: NameReaction[] = ['love', 'cute', 'maybe'];

async function react(req: Request, res: Response, reaction: NameReaction | null) {
  const result = await setReaction(req.user!.id, String(req.params.name), reaction);
  if ('error' in result) {
    res.status(result.status).json({ message: result.error });
    return;
  }
  if (result.notify && result.reaction) {
    notifyPartnerOfReaction(req.user!, result.partnerId, result.name, result.reaction);
  }
  res.json({ name: result.name, reaction: result.reaction });
}

// react to a name in the partner's favorites
partnerRouter.put('/reactions/:name', authenticateToken, async (req: Request, res: Response) => {
  const { reaction } = req.body ?? {};
  if (!REACTIONS.includes(reaction)) {
    res.status(400).json({ message: `reaction must be one of ${REACTIONS.join(', ')}` });
    return;
  }
  await react(req, res, reaction);
});

// take a reaction back
partnerRouter.delete('/reactions/:name', authenticateToken, async (req: Request, res: Response) => {
  await react(req, res, null);
});

export { partnerRouter };
