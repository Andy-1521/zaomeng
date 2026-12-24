import { NextRequest, NextResponse } from 'next/server';
import { getDispatchActor } from '@/lib/dispatchActor';
import { DispatchAutomationError } from '@/lib/dispatchAutomationError';
import { readReviewPsd } from '@/lib/dispatchReviewPsd';
import { updateDispatchRequirements } from '@/storage/database/dispatchRequirements';
import { isLocalDispatchPreviewRequest, updatePreviewDispatchRequirements } from '@/lib/localPreviewDispatchOrders';

export async function POST(request: NextRequest, context: { params: Promise<{id:string}> }) {
  try {
    if (request.headers.get('sec-fetch-site') === 'cross-site') throw new DispatchAutomationError(403,'请在站内操作');
    const actor = await getDispatchActor(request);
    if (!actor) throw new DispatchAutomationError(401,'请先登录');
    const {id} = await context.params;
    const body = await request.json().catch(()=>null);
    if (actor.preview && isLocalDispatchPreviewRequest(request.nextUrl)) {
      try {
        await updatePreviewDispatchRequirements(id, actor.id, body);
      } catch (error) {
        const message = error instanceof Error ? error.message : '更新要求失败，请稍后重试';
        const status = /订单已变化/.test(message) ? 409 : /找不到订单/.test(message) ? 404 : 400;
        throw new DispatchAutomationError(status, message);
      }
      return NextResponse.json({success:true});
    }
    if (actor.preview) throw new DispatchAutomationError(503,'当前演示订单暂不支持更新要求');
    await updateDispatchRequirements(id,actor.id,body,async key => {
      try {
        await readReviewPsd(key,null);
        await readReviewPsd(key,0);
      } catch { throw new DispatchAutomationError(422,'无法读取 PSD 模板，请检查文件后重试'); }
    });
    return NextResponse.json({success:true});
  } catch (error) {
    if (error instanceof DispatchAutomationError) return NextResponse.json({success:false,message:error.message},{status:error.status});
    return NextResponse.json({success:false,message:'更新要求失败，请稍后重试'},{status:500});
  }
}
