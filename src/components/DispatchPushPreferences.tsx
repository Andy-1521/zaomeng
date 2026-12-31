'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Moon, Settings2, Settings } from 'lucide-react';
import { adminTopics, buyerTopics, topicEnabled, type PushPreferences, type PushTopic, type QuietHours } from '@/lib/dispatchPushPreferences';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import controls from './DispatchControls.module.css';
import Button from './ui/Button';

const endpoint = '/api/notifications/push?preferences=1';
type Change = { topic: PushTopic; enabled: boolean } | { quiet: QuietHours };

export function PushSwitch({ checked }: { checked: boolean }) {
  return <span aria-hidden className={'inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors '+(checked ? 'bg-emerald-500/80' : 'bg-white/20')}>
    <span className={'size-3 rounded-full bg-white transition-transform motion-reduce:transition-none '+(checked ? 'translate-x-3' : '')}/>
  </span>;
}

export default function DispatchPushPreferences({ accountId }: { accountId: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" variant="icon" title="通知偏好" aria-label="通知偏好" aria-haspopup="dialog"
      className="grid place-items-center" onClick={() => setOpen(true)}><Settings size={16} aria-hidden/></Button>
    {open && <Preferences key={accountId} accountId={accountId} close={() => setOpen(false)}/>}
  </>;
}

function Preferences({ accountId, close }: { accountId: string; close: () => void }) {
  const titleId = useId();
  const [settings, setSettings] = useState<PushPreferences>();
  const [admin, setAdmin] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<QuietHours>();
  const queued = useRef<QuietHours | undefined>(undefined);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const quiet = editing ?? settings?.quiet ?? { enabled:false, start:'23:00', end:'08:00', zone, allowCritical:false };

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 12000);
    setError('');
    void (async () => {
      const response = await fetch(endpoint, { cache:'no-store', signal:controller.signal });
      const data = await response.json();
      if (!response.ok || !data.success || data.accountId !== accountId || !data.preferences) throw new Error();
      setAdmin(data.audience === 'admin');
      setSettings(data.preferences);
    })().catch(() => setError('无法读取通知偏好')).finally(() => window.clearTimeout(timer));
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [accountId, retry]);

  async function save(change: Change) {
    if ('quiet' in change) {
      setEditing(change.quiet);
      if (saving) { queued.current = change.quiet; return; }
      if (!change.quiet.start || !change.quiet.end || change.quiet.start === change.quiet.end) {
        setError('请选择不同的开始和结束时间');
        return;
      }
    }
    setSaving(true);
    setError('');
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(endpoint, { method:'PATCH', signal:controller.signal,
        headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ accountId, ...change }) });
      const data = await response.json();
      if (!response.ok || !data.success || !data.preferences) throw new Error();
      setSettings(data.preferences);
    } catch { setError('保存未确认，请重新读取'); }
    finally {
      window.clearTimeout(timer);
      setSaving(false);
      setEditing(undefined);
      // A desktop time field can emit several edits while the first save is in flight.
      if (queued.current) {
        const latest = queued.current;
        queued.current = undefined;
        void save({ quiet:latest });
      }
    }
  }

  const toggle = (label: string, checked: boolean, change: Change, night = false) =>
    <Button key={label} type="button" role="switch" aria-checked={checked} disabled={saving}
      className="flex min-h-11 w-full items-center gap-2 text-left text-sm text-white/90 hover:text-white"
      onClick={() => void save(change)}>
      {night && <Moon size={15} aria-hidden className="text-[var(--zm-action)]"/>}
      <span className="grow">{label}</span><PushSwitch checked={checked}/>
    </Button>;
  const group = (name: string, topics: typeof adminTopics | typeof buyerTopics) =>
    <section className="border-t border-white/10 py-2">
      <h3 className="mt-1 text-xs font-medium text-[var(--zm-action)]">{name}</h3>
      {Object.entries(topics).map(([key, label]) => {
        const topic = key as PushTopic;
        const checked = topicEnabled(settings!, topic);
        return toggle(label, checked, { topic, enabled:!checked });
      })}
    </section>;
  return <FormDialog titleId={titleId} close={() => { if (!saving) close(); }}
    className={`${controls.scope} ${modal.panel} ${modal.reviewPanel} w-[min(400px,calc(100%-24px))] text-left`}>
    <FormDialogHeader title="通知偏好" titleId={titleId} icon={<Settings2 size={18}/>} close={close} disabled={saving} closeLabel="关闭通知偏好"/>
    <div className={`${modal.body} px-5`}>
      {settings ? <>
        <section className="py-1">
          {toggle('勿扰时段', quiet.enabled, { quiet:{ ...quiet, enabled:!quiet.enabled } }, true)}
          {quiet.enabled && <>
            <div className="grid grid-cols-2 gap-3 pb-2">
              {(['start','end'] as const).map(field => <label key={field} className="min-w-0 text-xs text-white/65">
                {field === 'start' ? '开始' : quiet.start > quiet.end ? '次日结束' : '结束'}
                <input type="time" value={quiet[field]} disabled={saving && !editing}
                  onChange={e => void save({ quiet:{ ...quiet, [field]:e.target.value } })}
                  className="mt-1 block h-10 w-full min-w-0 rounded-md border border-white/10 bg-black/20 px-2 text-base text-white"/>
              </label>)}
            </div>
            {quiet.zone !== zone && <p className="text-xs text-white/60">时区 {quiet.zone}</p>}
            {admin && toggle('特急和超时仍提醒',quiet.allowCritical,{ quiet:{ ...quiet, allowCritical:!quiet.allowCritical } })}
          </>}
        </section>
        {admin && group('订单管理', adminTopics)}
        {group('我的订单与咨询', buyerTopics)}
      </> : !error && <p role="status" className="py-6 text-sm">正在读取…</p>}
    </div>
    <div className={`${modal.footer} justify-between text-xs text-white/60`} role="status">
      {error ? <><span className="text-amber-200">{error}</span><Button type="button" className="text-[var(--zm-action)]" onClick={() => { setEditing(undefined); setSettings(undefined); setRetry(n => n+1); }}>重新读取</Button></>
        : saving ? '正在保存…' : '同步至本账号所有手机，站内通知不受影响'}
    </div>
  </FormDialog>;
}
