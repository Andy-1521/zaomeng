'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronRight, QrCode, Smartphone } from 'lucide-react';
import { siteOrigin } from '@/lib/publicPages';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import controls from './DispatchControls.module.css';
import Button from './ui/Button';
import CloseButton from './ui/CloseButton';
import DispatchPushPreferences from './DispatchPushPreferences';

type Summary = { admin: boolean; enabled: boolean };
type Props = { accountId: string; placement: 'center' | 'order' | 'receipt'; dismiss?: () => void };

function SetupCode() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const preview = location.protocol !== 'https:';
  const href = new URL('/dispatch?view=mine&phoneNotify=1', preview ? siteOrigin : location.origin).href;
  useEffect(() => {
    let active = true;
    void import('qrcode').then(({ default: qr }) => {
      if (active && canvas.current) return qr.toCanvas(canvas.current, href, { width: 205, margin: 4 });
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [href]);
  return <>
    {failed ? <p className="my-5 break-all text-sm">请用手机浏览器打开 {href}</p>
      : <canvas role="img" aria-label="手机通知设置二维码" width={205} height={205} ref={canvas} className="mx-auto my-4 max-w-full rounded-lg"/>}
    <p className="text-xs leading-5 text-white/65">用手机浏览器扫码，登录同一账号后开启通知。</p>
    {preview && <p className="mt-1 text-xs text-white/50">本地预览，二维码指向正式站。</p>}
  </>;
}

export default function DesktopPushEntry({ accountId, placement, dismiss }: Props) {
  const afterOrder = placement !== 'center';
  const receipt = placement === 'receipt';
  const titleId = useId();
  const [summary, setSummary] = useState<Summary>();
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [seenKey] = useState(() => {
    if (!afterOrder) return null;
    const key = 'dispatch-push-hint:' + accountId;
    try { return localStorage.getItem(key) ? null : key; } catch { return key; }
  });
  const skip = hidden || (afterOrder && !seenKey);
  useEffect(() => {
    if (skip) return;
    const controller = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const response = await fetch('/api/notifications/push?summary=1', { cache: 'no-store', signal: controller.signal });
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok || !data.success || !data.enabled || data.accountId !== accountId || typeof data.hasDevice !== 'boolean') {
          setSummary(undefined);
          setOpen(false);
          return;
        }
        setSummary({ enabled: data.hasDevice, admin: data.audience === 'admin' });
      } catch { /* A failed status read must not prompt enrollment. */ }
      finally { pending = false; }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = open ? window.setInterval(refresh, 5000) : undefined;
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [accountId, open, skip]);
  useEffect(() => {
    if (!seenKey || !summary) return;
    try { localStorage.setItem(seenKey, '1'); } catch { /* Dismissal still works on this page. */ }
  }, [seenKey, summary]);

  if (!summary || skip || (afterOrder && summary.enabled && !open)) return null;
  const { admin, enabled } = summary;
  const close = () => setOpen(false);
  return <>
    {afterOrder ? <div className={'flex flex-wrap items-center gap-x-3 text-xs leading-5 text-white/65 '+(receipt ? 'justify-center border-t border-white/10 px-3 py-2' : 'mb-2')}>
      <span className="inline-flex items-center gap-1.5"><Smartphone size={15} aria-hidden/>{admin ? '加急和待办手机提醒' : '作品交付时手机提醒'}</span>
      <Button type="button" aria-haspopup="dialog" onClick={()=>setOpen(true)} className="inline-flex min-h-9 items-center gap-1 text-[var(--zm-action)] hover:text-white"><QrCode size={14} aria-hidden/>扫码开启</Button>
      {!receipt && <CloseButton aria-label="收起手机通知提示" onClick={()=>{ setHidden(true); dismiss?.(); }}/>}
    </div> : <div className="mx-2 mt-2 flex items-center gap-1"><Button type="button" onClick={()=>setOpen(true)} aria-haspopup="dialog"
      className="flex min-h-9 grow items-center gap-2 rounded-md px-2 text-xs text-white/85 hover:bg-white/10">
      <Smartphone size={15} aria-hidden/>手机通知
      <span className={'ml-auto inline-flex items-center gap-1 '+(enabled ? 'text-emerald-300' : 'text-cyan-200')}>
        {enabled ? <><Check size={14} aria-hidden/>已开启</> : '去设置'}<ChevronRight size={14} aria-hidden/>
      </span>
    </Button><DispatchPushPreferences accountId={accountId}/></div>}
    {open && <FormDialog titleId={titleId} close={close} className={`${controls.scope} ${modal.panel} ${modal.workspace} w-[min(360px,calc(100%-24px))] text-left`}>
      <FormDialogHeader title="手机通知" titleId={titleId} icon={<Smartphone size={18}/>} close={close} closeLabel="关闭手机通知"/>
      <div className="px-5 py-6 text-center text-sm leading-6">
        {enabled && <p role="status" className="mb-2 text-emerald-300">手机通知已开启</p>}
        {enabled ? <p className="mt-2 text-xs text-white/65">可在对应手机的通知中心关闭本机通知。</p> : <>
          <p>{admin ? '接收加急、临期和订单待办提醒' : '作品和修改稿交付时，手机会收到提醒'}</p><SetupCode/>
        </>}
      </div>
    </FormDialog>}
  </>;
}
