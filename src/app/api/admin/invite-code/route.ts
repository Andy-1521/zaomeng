import { NextRequest, NextResponse } from 'next/server';
import { getCookieUserId } from '@/lib/serverAuth';
import { InvitationError, setPersonalInvite } from '@/storage/database/invitations';

export async function POST(request: NextRequest) {
  const actor = getCookieUserId(request);
  if (!actor) return NextResponse.json({success:false,message:'请先登录'},{status:401});
  const body = await request.json().catch(() => null);
  if (typeof body?.userId !== 'string' || !body.userId || body.userId.length > 36 || typeof body.enabled !== 'boolean')
    return NextResponse.json({success:false,message:'参数无效'},{status:400});
  try {
    const inviteCode = await setPersonalInvite(actor,body.userId,body.enabled);
    return NextResponse.json({success:true,data:{inviteCode}});
  } catch (error) {
    const failure = error instanceof InvitationError ? error : new InvitationError('邀请码更新失败，请重试',503);
    return NextResponse.json({success:false,message:failure.message},{status:failure.status});
  }
}
