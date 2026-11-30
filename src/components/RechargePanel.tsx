'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { diamondPackages, formatDiamonds } from '@/lib/diamondWallet';
import { showToast } from '@/lib/toast';
import { useUser } from '@/contexts/UserContext';
import DiamondIcon from './DiamondIcon';
import ContactAdminCard from './ContactAdminCard';

type RechargeOrder = { orderNumber: string; description: string; status: string; points: number; diamonds?: number };
type Entry = { reference_id: string; kind: string; ordinary_delta: number; vip_delta: number; list_cents: number };
const labels: Record<string, string> = { redeem: '兑换码充值', exchange: '钻石换积分', dispatch: '派单', 'market-buy': '图市购买', 'market-sale': '图市收益' };
const panel = 'rounded-2xl border border-white/10 bg-white/[0.035] p-4 sm:p-5';
const input = 'mt-3 w-full rounded-xl border border-white/15 bg-black/25 px-3 py-2.5 text-sm text-white';
const button = 'mt-3 rounded-xl bg-cyan-100 px-4 py-2.5 text-sm font-semibold text-slate-950 disabled:opacity-45';

export default function RechargePanel({ onRechargeUpdated }: { onRechargeUpdated?: () => void | Promise<void> }) {
  const { user } = useUser();
  const [code, setCode] = useState('');
  const [amount, setAmount] = useState('1');
  const [busy, setBusy] = useState(false);
  const [orders, setOrders] = useState<RechargeOrder[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [historyError, setHistoryError] = useState(false);
  const requestId = useRef('');
  const inFlight = useRef(false);
  const balance = (user?.ordinaryCents || 0) + (user?.vipCents || 0);
  const exchange = Number(amount);
  const validExchange = Number.isSafeInteger(exchange) && exchange > 0 && exchange <= 100000;
  const loadHistory = useCallback(async () => {
    try {
      const reply = await fetch('/api/recharge/orders', { cache: 'no-store' });
      const result = await reply.json();
      if (!reply.ok || !Array.isArray(result.data)) throw new Error();
      setOrders(result.data.filter((o: RechargeOrder) => !o.diamonds));
      setEntries(result.entries || []);
      setHistoryError(false);
    } catch { setHistoryError(true); }
  }, []);
  useEffect(() => { void loadHistory(); }, [loadHistory]);

  async function submit(mode: 'exchange' | 'redeem') {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      if (!requestId.current) requestId.current = crypto.randomUUID();
      const response = await fetch('/api/recharge/' + mode, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(mode === 'exchange' ? { amount: exchange, requestId: requestId.current } : { code: code.trim() }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.message || '兑换失败');
      const earned = mode === 'exchange' ? data.points + ' 积分' : data.data.diamonds ? data.data.diamonds + ' 钻石' : data.data.points + ' 积分';
      showToast('已到账 ' + earned, 'success');
      if (mode === 'exchange') requestId.current = '';
      else setCode('');
      await Promise.all([loadHistory(), onRechargeUpdated?.()]);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '兑换失败，请重试', 'error');
    } finally { inFlight.current = false; setBusy(false); }
  }

  return <div className="space-y-4">
    <section className={panel}>
      <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 className="text-lg font-semibold">钻石充值</h2><span className="inline-flex items-center gap-1.5 text-sm text-cyan-100"><DiamondIcon />可用 {formatDiamonds(balance)} 钻</span></div>
      <p className="mt-1 text-sm text-white/60">选择面额前往链动小铺购买，付款后复制兑换码，回到这里兑换。</p>
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3">{diamondPackages.map(pack =>
        <a href={pack.url} key={pack.amount} target="_blank" rel="noopener noreferrer" className={'flex flex-col justify-between gap-2 rounded-xl border p-3 transition hover:bg-white/10 ' + (pack.vip ? 'border-amber-200/30 bg-amber-300/[.06]' : 'border-white/12 bg-white/[.025]')}>
          <span className="inline-flex items-center gap-2 font-semibold text-white"><DiamondIcon />{pack.amount.toLocaleString()} 钻</span>
          <span className="text-xs text-white/65">¥{pack.amount.toLocaleString()} ↗</span>
          {pack.vip && <span className="text-xs text-amber-200">VIP · 派单 / 买图享 9 折</span>}
        </a>
      )}</div>
    </section>
    <div className="grid gap-4 md:grid-cols-2">
      <form className={panel} onSubmit={e => { e.preventDefault(); void submit('redeem'); }}>
        <label htmlFor="wallet-code" className="font-semibold">兑换码到账</label>
        <p className="mt-1 text-xs text-white/55">小铺钻石码、已发行的积分码均可使用。</p>
        <input id="wallet-code" className={input} value={code} onChange={e => setCode(e.target.value)} placeholder="粘贴兑换码" maxLength={64} autoComplete="off" />
        <button className={button} disabled={busy || !code.trim()}>兑换到账</button>
      </form>
      <form className={panel} onSubmit={e => { e.preventDefault(); void submit('exchange'); }}>
        <label htmlFor="wallet-exchange" className="font-semibold">钻石换积分</label>
        <p className="mt-1 text-xs text-white/55">1 钻换 40 积分，优先使用普通余额。</p>
        <input id="wallet-exchange" className={input} type="number" min="1" step="1" max="100000" value={amount} onChange={e => { requestId.current = ''; setAmount(e.target.value); }} />
        <button className={button} disabled={busy || !validExchange || balance < exchange * 100}>换取 {validExchange ? exchange * 40 : 0} 积分</button>
      </form>
    </div>
    <section className={panel}><div className="flex items-center justify-between"><h3 className="font-semibold">钱包明细</h3><button onClick={() => void loadHistory()} className="text-xs text-white/60">刷新</button></div>
      {historyError ? <p className="mt-3 text-sm text-white/60">记录暂时无法加载，请刷新。</p> : !orders.length && !entries.length ? <p className="mt-3 text-sm text-white/55">暂无记录</p> : orders.map(order =>
        <div key={order.orderNumber} className="mt-3 flex justify-between gap-3 border-t border-white/10 pt-3 text-sm"><span>{order.description} · {order.status}</span><span>{order.diamonds ? order.diamonds + ' 钻' : order.points + ' 积分'}</span></div>
      )}
      {entries.map(entry => {
        const delta = Number(entry.ordinary_delta) + Number(entry.vip_delta);
        return <div key={entry.kind + entry.reference_id} className="mt-3 flex justify-between gap-3 border-t border-white/10 pt-3 text-sm">
          <span>{labels[entry.kind] || entry.kind}{entry.kind === 'redeem' && entry.vip_delta > 0 ? ' · VIP' : ''}</span>
          <span>{delta > 0 ? '+' : ''}{formatDiamonds(delta)} 钻</span>
        </div>;
      })}
    </section>
    <ContactAdminCard compact />
  </div>;
}
