import { NextRequest, NextResponse } from "next/server";
import { getDispatchActor } from "@/lib/dispatchActor";
import { DispatchCancellationError, parseCancellationChange } from "@/lib/dispatchCancellation";
import { cancelPreviewDispatchOrder } from "@/lib/localPreviewDispatchOrders";
import { dispatchOrderManager } from "@/storage/database/dispatchOrderManager";

export async function POST(request: NextRequest, {params}: {params:Promise<{id:string}>}) {
  try {
    if (request.headers.get("sec-fetch-site") === "cross-site") return NextResponse.json({message:"请在订单详情中操作"}, {status:403});
    const actor = await getDispatchActor(request);
    if (!actor) return NextResponse.json({message:"请先登录"}, {status:401});
    const {id} = await params;
    const body = await request.text();
    let change;
    if (body) {
      try { change = parseCancellationChange(JSON.parse(body)); }
      catch (error) { if (error instanceof SyntaxError) throw new DispatchCancellationError('申请格式错误',400); throw error; }
    }
    const refundedCents = actor.preview ? await cancelPreviewDispatchOrder(id, actor.id, change && {actor, change}) : await dispatchOrderManager.cancel(id, actor.id, change);
    return NextResponse.json({success:true, refundedCents});
  } catch (error) {
    if (error instanceof DispatchCancellationError) return NextResponse.json({message:error.message}, {status:error.status});
    return NextResponse.json({message:"取消订单失败，请刷新后重试"}, {status:503});
  }
}
