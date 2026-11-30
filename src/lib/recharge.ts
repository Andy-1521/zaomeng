export const RECHARGE_TOOL_PAGE = '积分充值';
export const RECHARGE_EXCHANGE_RATE = 40;
export const RECHARGE_PRESET_AMOUNTS = [10, 30, 50, 100, 200, 500, 1000] as const;

export const RECHARGE_CHANNEL_LABELS = {
  wechat: '微信支付',
  alipay: '支付宝',
} as const;

export type RechargeChannel = keyof typeof RECHARGE_CHANNEL_LABELS;
export type ZPayType = 'wxpay' | 'alipay';

export type ZPayCreatePaymentPayload = {
  pid: string;
  type: ZPayType;
  out_trade_no: string;
  notify_url: string;
  name: string;
  money: string;
  clientip: string;
  device?: string;
  param?: string;
};

export type ZPayNotifyPayload = {
  pid?: string;
  trade_no?: string;
  out_trade_no?: string;
  type?: string;
  name?: string;
  money?: string;
  trade_status?: string;
  status?: string;
  param?: string;
  sign?: string;
  sign_type?: string;
  [key: string]: unknown;
};

export function isRechargeTransaction(toolPage?: string | null) {
  return toolPage === RECHARGE_TOOL_PAGE;
}

export function normalizeRechargeChannel(value: unknown): RechargeChannel | null {
  if (value === 'wechat' || value === 'alipay') {
    return value;
  }

  return null;
}

export function toZPayType(channel: RechargeChannel): ZPayType {
  return channel === 'wechat' ? 'wxpay' : 'alipay';
}

export function rechargeBonusPoints(amountYuan: number) {
  return amountYuan === 500 || amountYuan === 1000 ? amountYuan * RECHARGE_EXCHANGE_RATE / 5 : 0;
}

export function calculateRechargePoints(amountYuan: number) {
  if (!Number.isFinite(amountYuan) || amountYuan <= 0) {
    return 0;
  }

  return Math.round(amountYuan * RECHARGE_EXCHANGE_RATE) + rechargeBonusPoints(amountYuan);
}

export function formatRechargeAmount(amountYuan: number) {
  return amountYuan.toFixed(2);
}

export function buildZPaySignString(params: Record<string, unknown>, key: string) {
  const query = Object.entries(params)
    .filter(([field, value]) => field !== 'sign' && field !== 'sign_type' && value !== undefined && value !== null && String(value) !== '')
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([field, value]) => `${field}=${String(value)}`)
    .join('&');

  return `${query}${key}`;
}

export async function createZPayMd5Sign(params: Record<string, unknown>, key: string) {
  const { createHash } = await import('crypto');
  return createHash('md5').update(buildZPaySignString(params, key), 'utf8').digest('hex').toLowerCase();
}

export async function verifyZPaySign(params: ZPayNotifyPayload, key: string) {
  if (!params.sign || !key) return false;
  const expected = await createZPayMd5Sign(params, key);
  return expected === String(params.sign).toLowerCase();
}

export function isZPayPaidStatus(value: unknown) {
  return value === 'TRADE_SUCCESS';
}
