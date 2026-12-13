import { POINTS_CREDIT, POINTS_DEBIT } from './adminPointAdjustment';
import { createHash } from 'node:crypto';
import { isRechargeTransaction, RECHARGE_EXCHANGE_RATE } from './recharge';

export type LedgerWallet = 'diamonds' | 'points';
export type LedgerTab = LedgerWallet | 'redemptions';
export type LedgerFilter = 'all' | 'income' | 'expense';
export type LedgerEntry = {
  id: string;
  reference: string | null;
  orderHref?: string;
  description: string;
  time: string | null;
  status: string;
  wallet: LedgerWallet;
  delta: number;
  orderPoints?: number;
  remainingPoints?: number;
  vipSavingsCents?: number;
  pockets?: { ordinary: number; vip: number };
};
export type DiamondRow = {
  order_number?: string | null; dispatch_id?: string | null;
  kind: string; reference_id: string; ordinary_delta: number; vip_delta: number; list_cents: number; created_at?: Date | string;
};
export type PointsRow = {
  id: string; order_number: string; tool_page: string; description: string;
  actual_points: number; remaining_points?: number; status: string; created_at: Date | string;
};

const diamondLabels: Record<string, string> = {
  'admin-adjust': '管理员调整钻石', redeem: '兑换码充值', exchange: '钻石换积分',
  'invite-reward': '邀请注册奖励',
  dispatch: '派单支付', 'dispatch-refund': '派单退款', 'market-buy': '图市购买', 'market-sale': '图市收益',
};

export function diamondEntry(row: DiamondRow): LedgerEntry {
  const ordinary = Number(row.ordinary_delta);
  const vip = Number(row.vip_delta);
  const paidWithVip = ordinary === 0 && vip < 0 && (row.kind === 'dispatch' || row.kind === 'market-buy');
  const savings = Number(row.list_cents) + vip;
  return {
    id: createHash('sha256').update(row.kind + ':' + row.reference_id).digest('hex'),
    reference: row.order_number ?? null,
    orderHref: (row.kind === 'dispatch' || row.kind === 'dispatch-refund') && row.dispatch_id && row.order_number
      ? '/dispatch?view=mine&order=' + encodeURIComponent(row.dispatch_id) : undefined,
    description: diamondLabels[row.kind] ?? '钻石变动', status: '成功',
    time: row.created_at ? new Date(row.created_at).toISOString() : null,
    wallet: 'diamonds',
    vipSavingsCents: paidWithVip && savings > 0 ? savings : undefined,
    delta: ordinary + vip, pockets: { ordinary, vip },
  };
}

export function previewDiamondEntries(entries: DiamondRow[], orders: { id: string; userId: string; orderNumber: string; createdAt: string }[], userId: string) {
  const byNumber = new Map(orders.filter(order => order.userId === userId).map(order => [order.orderNumber, order]));
  return entries.map(entry => {
    if (entry.kind !== 'dispatch' && entry.kind !== 'dispatch-refund') return diamondEntry(entry);
    // Preview payments retain the request ID. Resolve it against the saved order.
    const order = byNumber.get(entry.reference_id) || byNumber.get('DP' + entry.reference_id);
    return diamondEntry({ ...entry, order_number: order?.orderNumber, dispatch_id: order?.id, created_at: entry.created_at ?? order?.createdAt });
  });
}

export function pointsEntry(row: PointsRow): LedgerEntry {
  const recharge = isRechargeTransaction(row.tool_page);
  const market = row.tool_page === '图市收益' || row.tool_page === '图市购买';
  const income = recharge || row.tool_page === '图市收益' || row.tool_page === POINTS_CREDIT;
  const status = [POINTS_CREDIT, POINTS_DEBIT].includes(row.tool_page) ? '已调整' : recharge || market ? (row.status === '成功' && income ? '已到账' : row.status) : '任务' + row.status;
  const amount = Number(row.actual_points);
  return {
    id: row.id, reference: row.order_number, description: row.description || row.tool_page,
    status, time: new Date(row.created_at).toISOString(),
    remainingPoints: amount !== 0 && row.remaining_points != null ? Number(row.remaining_points) : undefined,
    wallet: 'points',
    delta: amount === 0 || income ? amount : -amount,
  };
}

export type RedemptionRow = Pick<PointsRow, 'id' | 'order_number' | 'actual_points' | 'status'> & {
  created_at?: Date | string;
  points?: number;
  description?: string;
  ordinary_delta: number | null;
  vip_delta: number | null;
};

export function redemptionEntry(row: RedemptionRow): LedgerEntry {
  const conversion = row.order_number.startsWith('EX');
  const online = row.order_number.startsWith('RC');
  const ordinary = Number(row.ordinary_delta ?? 0);
  const vip = Number(row.vip_delta ?? 0);
  const hasDiamonds = ordinary !== 0 || vip !== 0;
  const diamondCode = !conversion && hasDiamonds;
  const description = online ? row.description || '在线积分充值'
    : conversion ? '钻石换积分' : diamondCode ? '钻石码兑换' : '积分码兑换';
  return {
    id: row.id, reference: row.order_number, status: row.status === '成功' ? '已到账' : row.status,
    description,
    orderPoints: online && row.status !== '成功' ? Number(row.points) : undefined,
    wallet: diamondCode ? 'diamonds' : 'points',
    delta: diamondCode ? ordinary + vip : Number(row.actual_points),
    pockets: hasDiamonds ? { ordinary, vip } : undefined,
    time: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

export function previewRedemptions(entries: DiamondRow[]): LedgerEntry[] {
  return entries.filter(entry => entry.kind === 'redeem' || entry.kind === 'exchange').map(entry => {
    const conversion = entry.kind === 'exchange';
    const record = redemptionEntry({
      id: entry.kind + ':' + entry.reference_id,
      order_number: conversion ? 'EX' + entry.reference_id : entry.reference_id,
      actual_points: conversion ? entry.list_cents * RECHARGE_EXCHANGE_RATE / 100 : 0,
      ordinary_delta: entry.ordinary_delta, vip_delta: entry.vip_delta,
      created_at: entry.created_at, status: '成功',
    });
    return { ...record, reference: entry.order_number ?? null, id: diamondEntry(entry).id };
  });
}
