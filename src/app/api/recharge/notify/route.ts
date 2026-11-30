import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { getMysqlPool } from '@/storage/database';
import {
  formatRechargeAmount,
  isZPayPaidStatus,
  RECHARGE_TOOL_PAGE,
  verifyZPaySign,
  type ZPayNotifyPayload,
} from '@/lib/recharge';

export const dynamic = 'force-dynamic';

type RechargeTransactionRow = RowDataPacket & {
  id: string;
  user_id: string;
  order_number: string;
  tool_page: string;
  points: number;
  actual_points: number;
  remaining_points: number;
  status: string;
  request_params: string | null;
  result_data: string | null;
};

type RechargeUserRow = RowDataPacket & {
  id: string;
  points: number;
};

function parseJsonObject(value: string | null) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function buildResultData(existing: string | null, payload: Record<string, unknown>) {
  const previous = parseJsonObject(existing);
  return JSON.stringify({
    ...(previous || {}),
    ...payload,
  });
}

function getZPayKey() {
  return process.env.ZPAY_KEY?.trim() || '';
}

function getZPayPid() {
  return process.env.ZPAY_PID?.trim() || '';
}

function toPayloadFromSearchParams(params: URLSearchParams): ZPayNotifyPayload {
  const payload: ZPayNotifyPayload = {};
  params.forEach((value, key) => {
    payload[key] = value;
  });
  return payload;
}

async function toPayloadFromRequest(request: NextRequest) {
  if (request.method === 'GET') {
    return toPayloadFromSearchParams(request.nextUrl.searchParams);
  }

  const contentType = request.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return await request.json() as ZPayNotifyPayload;
  }

  const form = await request.formData();
  const payload: ZPayNotifyPayload = {};
  form.forEach((value, key) => {
    payload[key] = typeof value === 'string' ? value : value.name;
  });
  return payload;
}

function textResponse(text: string, status = 200) {
  return new NextResponse(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

async function handleNotify(request: NextRequest) {
  const key = getZPayKey();
  const pid = getZPayPid();

  if (!key || !pid) {
    return textResponse('zpay not configured', 503);
  }

  const body = await toPayloadFromRequest(request);
  const orderNumber = typeof body.out_trade_no === 'string' ? body.out_trade_no.trim() : '';

  if (!orderNumber) {
    return textResponse('missing out_trade_no', 400);
  }

  if (String(body.pid || '') !== pid) {
    return textResponse('invalid pid', 401);
  }

  const signValid = await verifyZPaySign(body, key);
  if (!signValid) {
    return textResponse('invalid sign', 401);
  }

  const pool = await getMysqlPool();
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [transactionRows] = await connection.query<RechargeTransactionRow[]>(
      `SELECT id, user_id, order_number, tool_page, points, actual_points, remaining_points, status, request_params, result_data
       FROM transactions
       WHERE order_number = ?
       FOR UPDATE`,
      [orderNumber],
    );

    const transaction = transactionRows[0];
    if (!transaction || transaction.tool_page !== RECHARGE_TOOL_PAGE) {
      await connection.rollback();
      return textResponse('order not found', 404);
    }

    if (transaction.status === '成功') {
      await connection.commit();
      return textResponse('success');
    }

    const params = parseJsonObject(transaction.request_params);
    const expectedAmount = Number(params?.amountYuan || 0);
    const callbackAmount = Number(body.money || 0);

    if (!Number.isFinite(expectedAmount) || expectedAmount <= 0 || formatRechargeAmount(expectedAmount) !== formatRechargeAmount(callbackAmount)) {
      await connection.rollback();
      return textResponse('money mismatch', 400);
    }

    const providerStatus = body.trade_status || body.status || '';
    if (!isZPayPaidStatus(providerStatus)) {
      const nextResultData = buildResultData(transaction.result_data, {
        provider: 'zpay',
        providerStatus,
        tradeNo: body.trade_no || '',
        raw: body,
      });

      await connection.query<ResultSetHeader>(
        `UPDATE transactions SET status = ?, result_data = ? WHERE order_number = ?`,
        ['处理中', nextResultData, orderNumber],
      );
      await connection.commit();
      return textResponse('success');
    }

    const paidPoints = Number(transaction.points || 0);
    if (!Number.isFinite(paidPoints) || paidPoints <= 0) {
      await connection.rollback();
      return textResponse('invalid points', 400);
    }

    const [userRows] = await connection.query<RechargeUserRow[]>(
      `SELECT id, points FROM users WHERE id = ? FOR UPDATE`,
      [transaction.user_id],
    );
    const user = userRows[0];
    if (!user) {
      await connection.rollback();
      return textResponse('user not found', 404);
    }

    const nextPoints = Number(user.points || 0) + paidPoints;
    await connection.query<ResultSetHeader>(
      `UPDATE users SET points = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?`,
      [nextPoints, user.id],
    );

    const nextResultData = buildResultData(transaction.result_data, {
      provider: 'zpay',
      providerStatus,
      tradeNo: body.trade_no || '',
      channel: body.type || '',
      paidPoints,
      paidAt: new Date().toISOString(),
      raw: body,
    });

    await connection.query<ResultSetHeader>(
      `UPDATE transactions
       SET status = '成功', actual_points = ?, remaining_points = ?, result_data = ?
       WHERE order_number = ?`,
      [paidPoints, nextPoints, nextResultData, orderNumber],
    );

    await connection.commit();
    return textResponse('success');
  } catch (error) {
    await connection.rollback();
    console.error('[RechargeNotify] Z-Pay回调处理失败:', error);
    return textResponse('server error', 500);
  } finally {
    connection.release();
  }
}

export async function GET(request: NextRequest) {
  return handleNotify(request);
}

export async function POST(request: NextRequest) {
  return handleNotify(request);
}
