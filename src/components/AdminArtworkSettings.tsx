'use client';

import { useEffect, useState, type FormEvent } from 'react';
import styles from './AdminArtworkReviews.module.css';

type Settings = {
  enabled: boolean;
  startHour: number;
  endHour: number;
  capacity: number;
  urgent9: boolean;
  urgent3: boolean;
};
const endpoint = '/api/admin/dispatch-reviews/settings';
const hours = Array.from({length:24}, (_, hour) => hour);
const capacities = Array.from({length:8}, (_, index) => index + 1);
const hourLabel = (hour: number) => String(hour).padStart(2,'0') + ':00';

async function readSettings(response: Response): Promise<Settings> {
  const body = await response.json();
  if (!response.ok || !body.settings) throw new Error(body.message || '接单设置暂时不可用');
  return body.settings;
}

export default function AdminArtworkSettings() {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, {cache:'no-store', signal:controller.signal}).then(readSettings).then(settings => {
      if (controller.signal.aborted) return;
      setSaved(settings);
      setDraft(settings);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '接单设置读取失败');
    });
    return () => controller.abort();
  }, [attempt]);

  function edit(changes: Partial<Settings>) {
    if (draft) setDraft({...draft,...changes});
    setMessage('');
    setError('');
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      const response = await fetch(endpoint, {
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(draft),
      });
      const current = await readSettings(response);
      setSaved(current);
      setDraft(current);
      setMessage('接单设置已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '接单设置保存失败');
    } finally {setSaving(false);}
  }

  return <div className={styles.settings}>
    <button type="button" className={styles.settingsToggle} aria-label="接单设置" aria-expanded={open}
      aria-controls="artwork-settings-form" onClick={()=>setOpen(!open)}>
      <strong>接单设置</strong>
      <span>{saved ? (saved.enabled ? '自动接单已开启' : '自动接单已暂停') : error ? '读取失败' : '读取中…'}</span>
      <span aria-hidden="true" className={styles.arrow}>{open ? '▴' : '▾'}</span>
    </button>
    {open && <form id="artwork-settings-form" aria-label="接单设置" className={styles.settingsForm} onSubmit={save}>
      {draft && <fieldset disabled={saving}>
        <label className={styles.check}><input type="checkbox" checked={draft.enabled} onChange={e=>edit({enabled:e.target.checked})}/>启用自动接单</label>
        <div className={styles.workHours}>
          <label>开始时间<select value={draft.startHour} onChange={e=>edit({startHour:Number(e.target.value)})}>{hours.map(h=><option key={h} value={h}>{hourLabel(h)}</option>)}</select></label>
          <label>结束时间<select value={draft.endHour} onChange={e=>edit({endHour:Number(e.target.value)})}>{hours.map(h=><option key={h} value={h}>{hourLabel(h)}</option>)}</select></label>
          <label>未完成订单上限<select value={draft.capacity} onChange={e=>edit({capacity:Number(e.target.value)})}>{capacities.map(n=><option key={n} value={n}>{n} 单</option>)}</select></label>
        </div>
        <p className={styles.muted}>上海时间（Asia/Shanghai）。起止时间相同表示全天，结束时间较早表示次日结束。</p>
        <div className={styles.rush}>
          <span>24 小时单默认接单</span>
          <label className={styles.check}><input type="checkbox" checked={draft.urgent9} onChange={e=>edit({urgent9:e.target.checked})}/>接 9 小时单</label>
          <label className={styles.check}><input type="checkbox" checked={draft.urgent3} onChange={e=>edit({urgent3:e.target.checked})}/>接 3 小时单</label>
        </div>
        <button className={styles.refresh} type="submit" disabled={draft === saved || saving}>{saving ? '保存中…' : '保存设置'}</button>
      </fieldset>}
      {!draft && !error && <p role="status" className={styles.muted}>正在读取接单设置…</p>}
      {error && <p role="alert" className={styles.warning}>{error}</p>}
      {error && !draft && <button type="button" className={styles.refresh} onClick={()=>{setError('');setAttempt(n=>n+1);}}>重新读取</button>}
      {message && <p role="status" className={styles.muted}>{message}</p>}
    </form>}
  </div>;
}
