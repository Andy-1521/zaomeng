import { dispatchPricing, quoteDiamonds, type DiamondBalance } from './diamondWallet';

export const maxBatchSize = 20;
export type BatchItem = {
  id: string;
  title: string;
  hollow: boolean;
  note: string;
};

export function quoteBatch(count: number, hours: number, listing: boolean, balance: DiamondBalance) {
  const price = dispatchPricing(hours, listing);
  let { ordinaryCents, vipCents } = balance;
  const amounts = Array.from({ length: count }, () => {
    const quote = quoteDiamonds(price.list, ordinaryCents, vipCents, true, price.vip);
    ordinaryCents -= quote.ordinary;
    vipCents -= quote.vip;
    return quote.payable;
  });
  return { amounts, total: amounts.reduce((a, b) => a + b, 0), affordable: vipCents >= 0 };
}

export function duplicateIndices(keys: string[]) {
  const seen = new Map<string, number>();
  return keys.map((key, index) => {
    const first = seen.get(key);
    if (first !== undefined) return first;
    seen.set(key, index);
    return -1;
  });
}
