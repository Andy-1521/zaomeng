import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getDispatchActor } from '@/lib/dispatchActor';
import { reviewError, reviewJson } from '@/lib/dispatchReviewApi';
import { orderArtistUsage } from '@/storage/database/dispatchArtistUsage';

export async function GET(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor?.isAdmin || actor.preview) return reviewJson({message: '无权限访问'}, 403);
    const orderId = z.string().min(1).max(36).parse(request.nextUrl.searchParams.get('orderId'));
    return reviewJson({usage: await orderArtistUsage(orderId)});
  } catch (error) { return reviewError(error); }
}
