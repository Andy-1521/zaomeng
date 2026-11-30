import { previewWallet } from '@/lib/localPreviewDispatchOrders';
import { NextRequest, NextResponse } from 'next/server';
import { getCookieUserId } from '@/lib/serverAuth';
import type { RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from '@/storage/database/client';
import QRCode from 'qrcode';
import { transactionManager, userManager } from '@/storage/database';
import {
  calculateRechargePoints,
  createZPayMd5Sign,
  formatRechargeAmount,
  RECHARGE_CHANNEL_LABELS,
  RECHARGE_EXCHANGE_RATE,
  RECHARGE_TOOL_PAGE,
  normalizeRechargeChannel,
  toZPayType,
  type RechargeChannel,
  type ZPayCreatePaymentPayload,
} from '@/lib/recharge';
import { toUserFacingErrorMessage } from '@/lib/userFacingError';

const MIN_RECHARGE_AMOUNT = 1;
const MAX_RECHARGE_AMOUNT = 5000;
const POLL_SECONDS = 4;

type RechargeRequestParams = {
  kind?: 'recharge-order';
  diamonds?: number;
  amountYuan?: number;
  exchangeRate?: number;
  channel?: RechargeChannel;
  channelLabel?: string;
  points?: number;
  qrPayload?: string;
  qrImageUrl?: string | null;
  payUrl?: string | null;
  zpayTradeNo?: string | null;
  provider?: string;
  createdAt?: string;
};

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '未知错误';
}

function getSafeRechargeErrorMessage(error: unknown, fallback = '充值服务暂时不可用，请稍后重试') {
  const message = getErrorMessage(error);
  if (
    message === '在线支付暂未配置，请使用兑换码或联系管理员'
    || message === '创建支付订单失败'
  ) {
    return message;
  }
  return toUserFacingErrorMessage(message, fallback);
}

function generateRechargeOrderNumber() {
  const timestamp = Date.now().toString();
  const random = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
  return `RC${timestamp}${random}`;
}

function parseRequestParams(raw: string | null): RechargeRequestParams | null {
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RechargeRequestParams;
    }
  } catch {
    return null;
  }

  return null;
}

function getSiteOrigin(request: NextRequest) {
  const configured = process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL;
  if (configured) return configured.replace(/\/+$/, '');

  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() || request.headers.get('host');
  if (forwardedProto && forwardedHost) return `${forwardedProto}://${forwardedHost}`;

  return request.nextUrl.origin;
}

function getClientIp(request: NextRequest) {
  return request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || request.headers.get('x-real-ip')?.trim()
    || '127.0.0.1';
}

function getZPayConfig() {
  const pid = process.env.ZPAY_PID?.trim() || '';
  const key = process.env.ZPAY_KEY?.trim() || '';
  const apiBase = (process.env.ZPAY_API_BASE || 'https://zpayz.cn').replace(/\/+$/, '');
  return { pid, key, apiBase };
}

function isDatabaseUnavailable(error: unknown) {
  const message = [
    error instanceof Error ? error.message : '',
    error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
  ].join(' ');
  return message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT') || message.includes('connect ');
}

function isLocalRechargePreviewRequest(request: NextRequest) {
  const hostname = request.nextUrl.hostname;
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isLocalWorkspace = process.cwd().startsWith('/Users/andy/Documents/zaomeng/');
  return isLocalHost && isLocalWorkspace;
}

async function buildQrImageUrl(payload: string) {
  return QRCode.toDataURL(payload, {
    errorCorrectionLevel: 'M',
    margin: 1,
    scale: 8,
    color: {
      dark: '#111111',
      light: '#ffffff',
    },
  });
}

async function createZPayPayment(params: {
  request: NextRequest;
  orderNumber: string;
  channel: RechargeChannel;
  amountYuan: number;
  points: number;
}) {
  const config = getZPayConfig();
  if (!config.pid || !config.key) {
    throw new Error('在线支付暂未配置，请使用兑换码或联系管理员');
  }

  const origin = getSiteOrigin(params.request);
  const payload: ZPayCreatePaymentPayload = {
    pid: config.pid,
    type: toZPayType(params.channel),
    out_trade_no: params.orderNumber,
    notify_url: `${origin}/api/recharge/notify`,
    name: `造梦AI积分充值 ${params.amountYuan}元`,
    money: formatRechargeAmount(params.amountYuan),
    clientip: getClientIp(params.request),
    device: 'pc',
    param: JSON.stringify({ kind: 'recharge-order', points: params.points }),
  };
  const sign = await createZPayMd5Sign(payload, config.key);
  const formData = new FormData();

  for (const [field, value] of Object.entries({ ...payload, sign, sign_type: 'MD5' })) {
    formData.append(field, String(value));
  }

  const response = await fetch(`${config.apiBase}/mapi.php`, {
    method: 'POST',
    body: formData,
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`支付接口返回异常: ${text.slice(0, 120)}`);
  }

  if (!response.ok || Number(data.code) !== 1) {
    throw new Error(typeof data.msg === 'string' ? data.msg : '创建支付订单失败');
  }

  const zpayTradeNo = typeof data.trade_no === 'string' ? data.trade_no : typeof data.O_id === 'string' ? data.O_id : null;
  const payUrl = [data.payurl, data.payurl2].find((value): value is string => typeof value === 'string' && value.startsWith('http')) || null;
  const qrcode = typeof data.qrcode === 'string' && data.qrcode ? data.qrcode : null;
  const qrImageUrl = typeof data.img === 'string' && data.img ? data.img : qrcode ? await buildQrImageUrl(qrcode) : payUrl ? await buildQrImageUrl(payUrl) : null;

  return {
    provider: 'zpay',
    zpayTradeNo,
    payUrl,
    qrPayload: qrcode || payUrl || '',
    qrImageUrl,
    raw: {
      code: data.code,
      msg: data.msg,
      trade_no: data.trade_no,
      O_id: data.O_id,
      hasPayUrl: Boolean(payUrl),
      hasQrImage: Boolean(qrImageUrl),
    },
  };
}

function toRechargeTransaction(transaction: Awaited<ReturnType<typeof transactionManager.getTransactionByOrderNumber>>) {
  if (!transaction) return null;

  const params = parseRequestParams(transaction.requestParams);
  const points = params?.points ?? transaction.points;
  const amountYuan = params?.amountYuan ?? Math.round(points / RECHARGE_EXCHANGE_RATE);
  const channel = normalizeRechargeChannel(params?.channel);

  return {
    id: transaction.id,
    orderNumber: transaction.orderNumber,
    toolPage: transaction.toolPage,
    description: transaction.description,
    amountYuan,
    points,
    channel,
    diamonds: params?.diamonds || 0,
    channelLabel: channel ? RECHARGE_CHANNEL_LABELS[channel] : '充值',
    status: transaction.status,
    remainingPoints: transaction.remainingPoints,
    actualPoints: transaction.actualPoints,
    createdAt: transaction.createdAt,
    pollSeconds: POLL_SECONDS,
    qrPayload: params?.qrPayload ?? null,
    qrImageUrl: params?.qrImageUrl ?? null,
    payUrl: params?.payUrl ?? null,
    zpayTradeNo: params?.zpayTradeNo ?? null,
    requestParams: params,
  };
}

export async function GET(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const orderNumber = searchParams.get('orderNumber');

    if (orderNumber) {
      const transaction = await transactionManager.getTransactionByOrderNumber(orderNumber);

      if (!transaction || transaction.userId !== userId || transaction.toolPage !== RECHARGE_TOOL_PAGE) {
        return NextResponse.json({ success: false, message: '充值订单不存在' }, { status: 404 });
      }

      return NextResponse.json({ success: true, data: toRechargeTransaction(transaction) });
    }

    let transactions;
    try {
      transactions = await transactionManager.getAllTransactions(0, 50, {
        userId,
        toolPage: RECHARGE_TOOL_PAGE,
      });
    } catch (error) {
      if (isDatabaseUnavailable(error) && isLocalRechargePreviewRequest(request)) {
        return NextResponse.json({ success: true, data: [], entries: (await previewWallet(userId)).entries, preview: true });
      }
      throw error;
    }
    const rechargeOrders = transactions
      .map((transaction) => toRechargeTransaction(transaction))
      .filter((item): item is NonNullable<ReturnType<typeof toRechargeTransaction>> => Boolean(item));

    const [entries] = await (await getMysqlPool()).query<RowDataPacket[]>(
      'SELECT reference_id,kind,ordinary_delta,vip_delta,list_cents FROM diamond_entries WHERE user_id=? ORDER BY created_at DESC LIMIT 50', [userId]);
    return NextResponse.json({ success: true, data: rechargeOrders, entries });
  } catch (error) {
    console.error('[RechargeOrders] 查询失败:', error);
    return NextResponse.json(
      { success: false, message: getSafeRechargeErrorMessage(error, '查询充值订单失败，请稍后重试') },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    const body = await request.json() as {
      amountYuan?: number;
      channel?: unknown;
    };

    const amountYuan = Number(body.amountYuan);
    const channel = normalizeRechargeChannel(body.channel);

    if (!Number.isInteger(amountYuan) || amountYuan < MIN_RECHARGE_AMOUNT || amountYuan > MAX_RECHARGE_AMOUNT) {
      return NextResponse.json(
        { success: false, message: `充值金额需为 ${MIN_RECHARGE_AMOUNT} - ${MAX_RECHARGE_AMOUNT} 元的整数` },
        { status: 400 }
      );
    }

    if (!channel) {
      return NextResponse.json({ success: false, message: '请选择支付方式' }, { status: 400 });
    }

    const zpayConfig = getZPayConfig();
    if (!zpayConfig.pid || !zpayConfig.key) {
      return NextResponse.json(
        { success: false, message: '在线支付暂未配置，请使用兑换码或联系管理员' },
        { status: 503 }
      );
    }

    const user = await userManager.getUserById(userId);
    if (!user) {
      return NextResponse.json({ success: false, message: '用户不存在' }, { status: 404 });
    }

    const points = calculateRechargePoints(amountYuan);
    const orderNumber = generateRechargeOrderNumber();
    const channelLabel = RECHARGE_CHANNEL_LABELS[channel];
    const baseRequestParams: RechargeRequestParams = {
      kind: 'recharge-order',
      amountYuan,
      exchangeRate: RECHARGE_EXCHANGE_RATE,
      channel,
      channelLabel,
      points,
      provider: 'zpay',
      createdAt: new Date().toISOString(),
    };

    await transactionManager.createTransaction({
      userId,
      orderNumber,
      toolPage: RECHARGE_TOOL_PAGE,
      description: `${channelLabel}充值 ${amountYuan} 元`,
      points,
      actualPoints: 0,
      remainingPoints: user.points || 0,
      status: '待支付',
      prompt: `${channelLabel}充值 ${amountYuan} 元`,
      requestParams: JSON.stringify(baseRequestParams),
      resultData: JSON.stringify({
        status: '待支付',
        provider: 'zpay',
      }),
    });

    let payment: Awaited<ReturnType<typeof createZPayPayment>>;
    try {
      payment = await createZPayPayment({ request, orderNumber, channel, amountYuan, points });
    } catch (error) {
      await transactionManager.updateTransaction(orderNumber, {
        status: '失败',
        resultData: JSON.stringify({
          status: '失败',
          provider: 'zpay',
          message: getErrorMessage(error),
        }),
      });
      throw error;
    }

    const requestParams: RechargeRequestParams = {
      ...baseRequestParams,
      qrPayload: payment.qrPayload,
      qrImageUrl: payment.qrImageUrl,
      payUrl: payment.payUrl,
      zpayTradeNo: payment.zpayTradeNo,
      provider: payment.provider,
    };

    const transaction = await transactionManager.updateTransaction(orderNumber, {
      status: '待支付',
      requestParams: JSON.stringify(requestParams),
      resultData: JSON.stringify({
        qrPayload: payment.qrPayload,
        qrImageUrl: payment.qrImageUrl,
        payUrl: payment.payUrl,
        zpayTradeNo: payment.zpayTradeNo,
        status: '待支付',
        provider: 'zpay',
        raw: payment.raw,
      }),
    });

    return NextResponse.json({
      success: true,
      message: '充值订单已创建',
      data: {
        ...toRechargeTransaction(transaction)!,
        qrImageUrl: payment.qrImageUrl,
        qrPayload: payment.qrPayload,
        payUrl: payment.payUrl,
        pollSeconds: POLL_SECONDS,
      },
    });
  } catch (error) {
    console.error('[RechargeOrders] 创建失败:', error);
    return NextResponse.json(
      { success: false, message: getSafeRechargeErrorMessage(error, '创建支付订单失败，请稍后重试') },
      { status: 500 }
    );
  }
}
