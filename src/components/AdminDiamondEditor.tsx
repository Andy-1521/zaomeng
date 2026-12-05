'use client';

import Button from "@/components/ui/Button";
import WorkspaceSelect from "./WorkspaceSelect";
import { useEffect, useState } from 'react';
import { formatDiamonds, type DiamondAdjustment } from '@/lib/diamondWallet';
import DiamondIcon from './DiamondIcon';

type Balance = { ordinaryCents: number; vipCents: number };
export default function AdminDiamondEditor({ userId, onSaved }: { userId: string; onSaved?: (balance: Balance) => void }) {
  const endpoint = '/api/admin/diamonds?userId=' + encodeURIComponent(userId);
  const [balance, setBalance] = useState<Balance | null>(null);
  const [pocket, setPocket] = useState<DiamondAdjustment['pocket']>('ordinaryCents');
  const [amount, setAmount] = useState('');
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  const [requestId, setRequestId] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message);
        if (!controller.signal.aborted) setBalance(data.balance);
      } catch (error) {
        if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : '读取余额失败');
      }
    }
    void load();
    return () => controller.abort();
  }, [endpoint, revision]);

  const [whole, fraction = ''] = amount.split('.');
  const cents = Number(whole + fraction.padEnd(2, '0'));
  const valid = /^\d+(\.\d{1,2})?$/.test(amount) && Number.isSafeInteger(cents);
  async function save() {
    if (!balance || !valid || saving) return;
    setSaving(true);
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pocket, expected: balance[pocket], target: cents, requestId }) });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 409) { setEditing(false); setBalance(null); setRevision(n => n + 1); }
        throw new Error(data.message);
      }
      setBalance(data.balance);
      onSaved?.(data.balance);
      setEditing(false);
      setMessage('钻石余额已保存');
    } catch (error) { setMessage(error instanceof Error ? error.message : '保存失败，请重试'); }
    finally { setSaving(false); }
  }
  return <section className="rounded-xl border border-cyan-200/15 bg-cyan-300/[.045] p-3 text-sm">
    <div className="flex items-center justify-between"><strong className="flex items-center gap-1.5"><DiamondIcon className="h-4 w-4" />钻石余额</strong>
      {!editing && balance && <Button type="button" className="rounded-lg px-2 py-1 text-xs text-cyan-200 hover:bg-white/10" onClick={() => {
        setAmount(String(balance[pocket] / 100)); setEditing(true); setMessage(''); setRequestId(crypto.randomUUID());
      }}>调整钻石</Button>}</div>
    {balance && <div className="mt-2 flex flex-wrap gap-x-4 text-xs text-white/70">普通 {formatDiamonds(balance.ordinaryCents)} 钻 <span>VIP {formatDiamonds(balance.vipCents)} 钻</span></div>}
    {balance && editing && <form className="mt-3 grid gap-2" onSubmit={e => { e.preventDefault(); void save(); }}>
      <div className="grid gap-1 text-xs text-white/70">余额类型
        <WorkspaceSelect label="余额类型" disabled={saving} value={pocket}
          options={[{value:'ordinaryCents', label:'普通钻石'}, {value:'vipCents', label:'VIP 钻石'}]} onChange={value => {
            const next = value === 'vipCents' ? 'vipCents' : 'ordinaryCents';
            setPocket(next);
            setAmount(String(balance[next] / 100));
            setRequestId(crypto.randomUUID());
          }} />
      </div>
      <label className="grid gap-1 text-xs text-white/70">调整后余额（钻）<input autoFocus required disabled={saving} inputMode="decimal" value={amount}
        onChange={e => { setAmount(e.target.value); setRequestId(crypto.randomUUID()); }}
        className="zaomeng-input rounded-lg px-3 py-2 text-base text-white" /></label>
      <div className="flex justify-end gap-2"><Button type="button" disabled={saving} onClick={() => setEditing(false)}>取消</Button>
        <Button variant="primary" disabled={!valid || saving || cents === balance[pocket]} className="rounded-lg px-3 py-1.5 disabled:opacity-40">{saving ? '保存中…' : '保存余额'}</Button></div>
    </form>}
    {message && <p role="status" className="mt-2 text-xs text-white/75">{message}</p>}
    {!balance && message && <Button type="button" onClick={() => setRevision(n => n + 1)}>重新读取</Button>}
  </section>;
}
