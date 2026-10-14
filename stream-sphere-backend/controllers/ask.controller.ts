import { Request, Response } from 'express';
import { Video } from '../models/video';
import { ragService } from '../services/rag.service';
import { redisService } from '../services/redis.service';

// Every ask costs an embedding and usually an LLM call, so besides the
// per-minute limiter each user gets a daily allowance (counted in Redis; with
// Redis down only the limiter applies).
const DAILY_ASK_LIMIT = 50;

interface AuthenticatedRequest extends Request {
  user?: { userId: string; email: string };
}

/**
 * POST /api/ask
 * Body: { question, videoId? } — videoId scopes the question to one video
 */
export async function askController(req: AuthenticatedRequest, res: Response): Promise<void> {
  if (!ragService.isEnabled()) {
    res.status(503).json({ error: "Ask isn't available yet." });
    return;
  }
  const userId = req.user?.userId;
  if (!userId) {
    res.status(401).json({ error: 'User not authenticated' });
    return;
  }

  const { question, videoId } = req.body as { question: string; videoId?: string };

  if (videoId && !(await Video.exists({ _id: videoId, status: 'ready' }))) {
    res.status(404).json({ error: 'Video not found' });
    return;
  }

  const dailyKey = `ss:ask:${userId}:${new Date().toISOString().slice(0, 10)}`;
  if ((await redisService.getCounter(dailyKey)) >= DAILY_ASK_LIMIT) {
    res.status(429).json({ error: `You've reached today's limit of ${DAILY_ASK_LIMIT} questions. Try again tomorrow.` });
    return;
  }
  await redisService.incr(dailyKey, 24 * 60 * 60);

  try {
    res.json(await ragService.ask(question, videoId));
  } catch (err: any) {
    console.error('[ask] failed:', err?.message ?? err);
    res.status(502).json({ error: "Couldn't answer right now. Please try again." });
  }
}
