export const defaultMarketPriceCents = 150;

export const diamondPackages = [
  { amount: 6, url: 'https://wzyp.cn/item/oqn9ll', vip: false },
  { amount: 50, url: 'https://wzyp.cn/item/lle9ks', vip: false },
  { amount: 100, url: 'https://wzyp.cn/item/qbra8v', vip: false },
  { amount: 200, url: 'https://wzyp.cn/item/6svny8', vip: false },
  { amount: 500, url: 'https://wzyp.cn/item/uqgii1', vip: true },
  { amount: 1000, url: 'https://wzyp.cn/item/y6k3l9', vip: true },
] as const;

// VIP rates are fixed: the one-diamond reduction applies after the previous discount.
const dispatchRates = new Map([
  [24, { list: 390, vip: 341 }],
  [9, { list: 490, vip: 431 }],
  [3, { list: 590, vip: 521 }],
]);

export function dispatchPricing(hours: number, allowMarketListing: boolean) {
  const rate = dispatchRates.get(hours);
  if (!rate) throw new Error('交付时效无效');
  const difference = allowMarketListing ? 0 : 50;
  return { list: rate.list + difference, vip: rate.vip + difference };
}

export function dispatchPrice(hours: number) {
  return dispatchPricing(hours, true).list;
}

// Existing listings store whole points. Convert at 40 points per diamond.
export function marketDiamondPrice(points: number) {
  return Math.round(points * 100 / 40);
}

export function formatDiamonds(cents: number) {
  return (cents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

export function quoteDiamonds(listPrice: number, ordinaryBalance: number, vipBalance: number, discount: boolean, discounted = Math.round(listPrice * 9 / 10)) {
  if (discount && vipBalance >= discounted) {
    return { ordinary: 0, vip: discounted, payable: discounted, affordable: true };
  }
  const ordinary = Math.min(ordinaryBalance, listPrice);
  const vip = listPrice - ordinary;
  return { ordinary, vip, payable: listPrice, affordable: vipBalance >= vip };
}

export type DiamondBalance = { ordinaryCents: number; vipCents: number };

export type DiamondAdjustment = {
  pocket: 'ordinaryCents' | 'vipCents';
  expected: number;
  target: number;
  requestId: string;
};

export function validDiamondAdjustment(value: Partial<DiamondAdjustment> | null): value is DiamondAdjustment {
  return !!value && (value.pocket === 'ordinaryCents' || value.pocket === 'vipCents')
    && [value.expected, value.target].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
    && typeof value.requestId === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value.requestId);
}

export function adjustmentDelta(balance: {ordinaryCents: number; vipCents: number}, change: DiamondAdjustment) {
  if (balance[change.pocket] !== change.expected) throw new Error('余额已变动，请核对最新余额再保存');
  const delta = change.target - change.expected;
  return { ordinary: change.pocket === 'ordinaryCents' ? delta : 0, vip: change.pocket === 'vipCents' ? delta : 0 };
}
