import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getDispatchActor } from '@/lib/dispatchActor';
import { reviewError, reviewJson } from '@/lib/dispatchReviewApi';
import { dispatchMarketSubmission } from '@/storage/database/dispatchMarketSubmission';

type Context = { params: Promise<{ id: string }> };
const input = z.object({
  deliveryVersion: z.number().int().nonnegative(),
  title: z.string().trim().min(1).max(120),
  priceCents: z.number().int().min(1).max(999900),
});

async function handle(request: NextRequest, context: Context) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor) return reviewJson({ message: '请先登录' }, 401);
    if (request.method !== 'GET' && request.headers.get('sec-fetch-site') === 'cross-site')
      return reviewJson({ message: '请在站内操作' }, 403);
    const payload = request.method === 'GET' ? undefined : input.parse(await request.json());
    const data = await dispatchMarketSubmission((await context.params).id, actor, payload);
    return reviewJson({ success: true, data });
  } catch (error) { return reviewError(error); }
}

export { handle as GET, handle as POST };
