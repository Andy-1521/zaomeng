'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import DiamondIcon from './DiamondIcon';
import PointsIconLabel from './PointsIconLabel';
import { formatDiamonds } from '@/lib/diamondWallet';
import type { LedgerEntry, LedgerFilter, LedgerTab } from '@/lib/accountLedger';

const filters: { key: LedgerFilter; label: string }[] = [
  { key: 'all', label: '全部' }, { key: 'income', label: '收入' }, { key: 'expense', label: '支出' },
  { key: 'pending', label: '待处理' }, { key: 'success', label: '成功' },
];

function signedDiamonds(cents: number) {
  return (cents > 0 ? '+' : '') + formatDiamonds(cents);
}

function LedgerRows({ wallet, filter, copy }: { wallet: LedgerTab; filter: LedgerFilter; copy: (value: string) => void }) {
  const [rows, setRows] = useState<LedgerEntry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const title = wallet === 'redemptions' ? '兑换/充值记录' : wallet === 'diamonds' ? '钻石明细' : '积分明细';

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ wallet, filter });
    if (cursor) params.set('cursor', cursor);
    async function load() {
      try {
        const response = await fetch('/api/user/ledger?' + params, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error();
        const page = await response.json();
        if (!Array.isArray(page.data)) throw new Error();
        if (!controller.signal.aborted) {
          setRows(previous => cursor ? [...previous, ...page.data] : page.data);
          setNext(page.nextCursor);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [wallet, filter, cursor, attempt]);

  return <section className="zaomeng-glass-panel overflow-hidden rounded-[1.4rem]" aria-label={title} aria-busy={busy}>
    <ul className="divide-y divide-white/10">
      {rows.map(row => <li key={row.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words text-sm font-medium text-white">{row.description}</span>
            {wallet !== 'diamonds' && <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-xs text-white/70">{row.status}</span>}
          </div>
          {row.time && <time dateTime={row.time} className="mt-1 block text-xs text-white/55">{new Date(row.time).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</time>}
          {row.reference && <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-white/55">
            {row.orderHref
              ? <Link href={row.orderHref} className="min-w-0 break-all text-cyan-200 underline underline-offset-2" title="查看派单详情">订单号 {row.reference}</Link>
              : <span>订单号 {row.reference.length > 18 ? row.reference.slice(0, 6) + '…' + row.reference.slice(-6) : row.reference}</span>}
            <button type="button" onClick={() => copy(row.reference!)} aria-label={'复制订单号 ' + row.reference} className="shrink-0 hover:text-white">复制</button>
          </div>}
        </div>
        <div className="text-right">
          <strong className={'inline-flex items-center gap-1 text-sm tabular-nums ' + (row.delta > 0 ? 'text-emerald-300' : row.delta < 0 ? 'text-rose-300' : 'text-white/55')}>
            {row.orderPoints !== undefined ? <>订单 {row.orderPoints.toLocaleString('zh-CN')} 积分</> : row.wallet === 'diamonds' ? <>{signedDiamonds(row.delta)} 钻</> : <>{row.delta > 0 ? '+' : ''}<PointsIconLabel points={row.delta} />{wallet === 'redemptions' && ' 积分'}</>}
          </strong>
          {row.pockets && <div className="mt-1 flex flex-col text-xs text-white/55">
            {row.pockets.ordinary !== 0 && <span>普通 {signedDiamonds(row.pockets.ordinary)} 钻</span>}
            {row.pockets.vip !== 0 && <span>VIP {signedDiamonds(row.pockets.vip)} 钻</span>}
            {row.vipSavingsCents !== undefined && <span className="text-emerald-300">VIP 实省 {formatDiamonds(row.vipSavingsCents)} 钻</span>}
          </div>}
        </div>
      </li>)}
    </ul>
    {busy ? <p className="p-5 text-center text-sm text-white/60">正在加载…</p>
      : error ? <div className="p-5 text-center text-sm text-white/60">明细暂时无法加载。<button className="ml-2 text-cyan-200" onClick={() => { setBusy(true); setError(false); setAttempt(n => n + 1); }}>重试</button></div>
      : rows.length === 0 ? <p className="p-8 text-center text-sm text-white/60">暂无{filter === 'all' ? title : '符合条件的记录'}</p>
      : next && <button type="button" className="w-full border-t border-white/10 py-3 text-sm text-cyan-200" onClick={() => { setBusy(true); setCursor(next); }}>加载更多</button>}
  </section>;
}

export default function AccountLedger({ copy }: { copy: (value: string) => void }) {
  const [wallet, setWallet] = useState<'diamonds' | 'points'>('diamonds');
  const [showHistory, setShowHistory] = useState(false);
  const [filter, setFilter] = useState<LedgerFilter>('all');
  const isDiamonds = wallet === 'diamonds';
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      {showHistory ? <h2 className="text-lg font-semibold text-white">兑换/充值记录</h2> : <div role="group" aria-label="明细账户" className="inline-flex rounded-2xl border border-white/12 bg-white/[0.035] p-1">
        {(['diamonds', 'points'] as const).map(key => <button type="button" key={key} aria-pressed={wallet === key}
          onClick={() => { setWallet(key); setFilter('all'); }}
          className={'inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 py-2 text-sm font-medium sm:px-4 ' + (key === wallet ? 'bg-white/12 text-white' : 'text-white/55 hover:text-white')}>
          {key === 'diamonds' && <DiamondIcon className="h-4 w-4" />}
          {key === 'points' && <Image src="/points-icon.png" alt="" width={16} height={16} />}
          {key === 'diamonds' ? '钻石明细' : '积分明细'}
        </button>)}
      </div>}
      <button type="button" className="zaomeng-ghost-button rounded-full px-4 py-2 text-sm" onClick={() => setShowHistory(open => !open)}>
        {showHistory ? '返回账户明细' : '查看兑换/充值记录'}
      </button>
    </div>
    {!showHistory && <div role="group" aria-label="交易筛选" className="flex flex-wrap items-center gap-2">
      {filters.filter(item => !isDiamonds || (item.key !== 'pending' && item.key !== 'success')).map(item =>
        <button type="button" key={item.key} aria-pressed={filter === item.key} onClick={() => setFilter(item.key)}
          className={'rounded-full border px-3 py-1.5 text-xs font-medium ' + (filter === item.key ? 'border-cyan-200/28 bg-cyan-300/[0.14] text-cyan-50' : 'border-white/10 text-white/60 hover:text-white')}>{item.label}</button>)}
    </div>}
    <LedgerRows key={showHistory ? 'redemptions' : wallet + filter} wallet={showHistory ? 'redemptions' : wallet} filter={showHistory ? 'all' : filter} copy={copy} />
    <Link href="/profile/recharge" className="inline-block text-sm text-cyan-200">前往充值中心 →</Link>
  </div>;
}
