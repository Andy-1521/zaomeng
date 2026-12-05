'use client';

import Button from "@/components/ui/Button";
import WorkspaceSelect from "./WorkspaceSelect";
import { useState } from 'react';
import { formatDiamonds, type DiamondAdjustment, type DiamondBalance } from '@/lib/diamondWallet';
import DiamondIcon from './DiamondIcon';

type Props = { userId: string; balance: DiamondBalance; canEdit: boolean; onBalance: (balance: DiamondBalance) => void };
export default function AdminDiamondEditor({ userId, balance, canEdit, onBalance }: Props) {
  const endpoint = '/api/admin/diamonds?userId=' + encodeURIComponent(userId);
  const [pocket, setPocket] = useState<DiamondAdjustment['pocket']>('ordinaryCents');
  const [amount, setAmount] = useState('');
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [expected, setExpected] = useState(0);
  const [requestId, setRequestId] = useState('');

  async function refresh() {
    setSaving(true);
    try {
      const response = await fetch(endpoint, { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      onBalance(result.balance);
      setNeedsRefresh(false);
      setMessage('余额已变动，请核对最新余额再调整');
    } catch {
      setNeedsRefresh(true);
      setMessage('最新余额读取失败，请重新读取');
    } finally { setSaving(false); }
  }

  const [whole, fraction = ''] = amount.split('.');
  const cents = Number(whole + fraction.padEnd(2, '0'));
  const valid = /^\d+(\.\d{1,2})?$/.test(amount) && Number.isSafeInteger(cents);
  async function save() {
    if (!canEdit || !valid || saving || needsRefresh) return;
    setSaving(true);
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pocket, expected, target: cents, requestId }) });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 409) { setEditing(false); await refresh(); return; }
        throw new Error(data.message);
      }
      onBalance(data.balance);
      setEditing(false);
      setMessage('钻石余额已保存');
    } catch (error) { setMessage(error instanceof Error ? error.message : '保存失败，请重试'); }
    finally { setSaving(false); }
  }
  return <section aria-label="钻石余额" className="rounded-xl border border-cyan-200/15 bg-cyan-300/[.045] p-3 text-sm">
    <div className="flex items-center justify-between"><strong className="flex items-center gap-1.5">钻石余额 <span>{formatDiamonds(balance.ordinaryCents + balance.vipCents)}</span><DiamondIcon className="h-4 w-4" /></strong>
      {canEdit && !editing && !needsRefresh && <Button type="button" disabled={saving} className="rounded-lg px-2 py-1 text-xs text-cyan-200 hover:bg-white/10" onClick={() => {
        setExpected(balance[pocket]); setAmount(String(balance[pocket] / 100)); setEditing(true); setMessage(''); setRequestId(crypto.randomUUID());
      }}>调整钻石</Button>}</div>
    <div className="mt-2 flex flex-wrap gap-x-4 text-xs text-white/70"><span>普通 {formatDiamonds(balance.ordinaryCents)} 钻</span><span>VIP {formatDiamonds(balance.vipCents)} 钻</span></div>
    {canEdit && editing && <form className="mt-3 grid gap-2" onSubmit={e => { e.preventDefault(); void save(); }}>
      <div className="grid gap-1 text-xs text-white/70">余额类型
        <WorkspaceSelect label="余额类型" disabled={saving} value={pocket}
          options={[{value:'ordinaryCents', label:'普通钻石'}, {value:'vipCents', label:'VIP 钻石'}]} onChange={value => {
            const next = value === 'vipCents' ? 'vipCents' : 'ordinaryCents';
            setPocket(next); setExpected(balance[next]);
            setAmount(String(balance[next] / 100));
            setRequestId(crypto.randomUUID());
          }} />
      </div>
      <label className="grid gap-1 text-xs text-white/70">调整后余额（钻）<input autoFocus required disabled={saving} inputMode="decimal" value={amount}
        onChange={e => { setAmount(e.target.value); setRequestId(crypto.randomUUID()); }}
        className="zaomeng-input rounded-lg px-3 py-2 text-base text-white" /></label>
      <div className="flex justify-end gap-2"><Button type="button" disabled={saving} onClick={() => setEditing(false)}>取消</Button>
        <Button variant="primary" disabled={!valid || saving || cents === expected} className="rounded-lg px-3 py-1.5 disabled:opacity-40">{saving ? '保存中…' : '保存余额'}</Button></div>
    </form>}
    {message && <p role="status" className="mt-2 text-xs text-white/75">{message}</p>}
    {needsRefresh && <Button type="button" disabled={saving} onClick={() => void refresh()}>重新读取</Button>}
  </section>;
}
