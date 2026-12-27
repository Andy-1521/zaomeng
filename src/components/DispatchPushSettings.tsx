'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Smartphone } from 'lucide-react';
import Button from '@/components/ui/Button';

const endpoint = '/api/notifications/push';
const worker = '/dispatch-push.js';
type Action = 'subscribe' | 'unsubscribe' | 'test';
type Settings = { publicKey: string; subscription: PushSubscription | null; subscribed: boolean; notice?: string };
class PushError extends Error {}

function keyBytes(publicKey: string) {
  return Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}

function matchesKey(subscription: PushSubscription, publicKey: string) {
  const key = subscription.options.applicationServerKey;
  if (!key) return false;
  const actual = new Uint8Array(key), expected = keyBytes(publicKey);
  return actual.length === expected.length && expected.every((byte, i) => actual[i] === byte);
}

function deviceNotice() {
  if (!window.isSecureContext) return '本机推送需要 HTTPS 安全连接。';
  const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (appleMobile && !matchMedia('(display-mode: standalone)').matches && !(navigator as Navigator & { standalone?: boolean }).standalone) {
    return '请在 Safari 中添加到主屏幕，再从主屏幕打开。';
  }
  if (!('serviceWorker' in navigator && 'Notification' in window && 'PushManager' in window)) return '当前浏览器不支持本机推送。';
}

const denied = '通知权限已关闭，请在系统或浏览器设置中允许通知。';

async function send(accountId: string, action: Action | 'status', subscription: PushSubscription) {
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId, action, subscription: subscription.toJSON() }),
  });
  const result = await response.json();
  if (!response.ok || result.success !== true) {
    if (response.status === 409) throw new PushError('账号或订阅已变化，请核对登录账号和本机绑定。');
    if (response.status === 429) throw new PushError('操作频繁，请稍后再试。');
    throw new PushError(result.message || '推送设置未成功，请重试。');
  }
  if (action !== 'test' && typeof result.subscribed !== 'boolean') throw new Error();
  return result.subscribed === true;
}

async function readSettings(accountId: string): Promise<Settings | null> {
  const response = await fetch(endpoint, { cache: 'no-store' });
  if (response.status === 401 || response.status === 403) return null;
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error();
  if (!data.enabled) return null;
  if (data.accountId !== accountId || !data.publicKey) throw new Error();
  const publicKey: string = data.publicKey;
  const notice = deviceNotice();
  if (notice) return { publicKey, notice, subscribed: false, subscription: null };
  const registration = await navigator.serviceWorker.getRegistration('/');
  const subscription = await registration?.pushManager.getSubscription() ?? null;
  const blocked = Notification.permission === 'denied' ? denied : undefined;
  if (!subscription) return { publicKey, subscription, subscribed: false, notice: blocked };
  if (registration?.active?.scriptURL !== new URL(worker, location.origin).href) {
    throw new PushError('本机已有其他推送服务，未更改订阅。');
  }
  const subscribed = await send(accountId, 'status', subscription);
  const stale = subscribed && (!matchesKey(subscription, publicKey) || Notification.permission !== 'granted');
  return { publicKey, subscription, subscribed, notice: stale ? '订阅已失效，请关闭后重新开启。' : blocked };
}

async function activateWorker() {
  let timer: number | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.register(worker, { scope: '/' }).then(() => navigator.serviceWorker.ready),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new PushError('推送服务启动超时，请重试。')), 15000);
      }),
    ]);
  } finally { window.clearTimeout(timer); }
}

async function enable(accountId: string, { publicKey }: Settings) {
  // Safari requires the permission prompt to start directly in the tap handler.
  if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') {
    throw new PushError(Notification.permission === 'denied' ? denied : '未允许通知，推送未开启。');
  }
  const registration = await activateWorker();
  if (registration.active?.scriptURL !== new URL(worker, location.origin).href) throw new Error();
  const manager = registration.pushManager;
  let subscription = await manager.getSubscription();
  if (subscription) {
    const mine = await send(accountId, 'status', subscription);
    if (!matchesKey(subscription, publicKey)) {
      if (mine || !await subscription.unsubscribe()) throw new Error();
      subscription = null;
    }
  }
  subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  if (!matchesKey(subscription, publicKey) || !await send(accountId, 'subscribe', subscription)) throw new Error();
  return { publicKey, subscription, subscribed: true };
}

export default function DispatchPushSettings({ accountId }: { accountId: string }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(false);
  const writing = useRef(false);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    if (writing.current) return;
    const id = ++sequence.current;
    void readSettings(accountId).then(current => {
      if (id === sequence.current) { setSettings(current); setError(''); }
    }, e => {
      if (id === sequence.current) setError(e instanceof PushError ? e.message : '无法读取本机待办推送设置。');
    });
  }, [accountId]);
  useEffect(() => {
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);
  useEffect(() => {
    if (!queued) return;
    const timer = window.setTimeout(() => setQueued(false), 10000);
    return () => window.clearTimeout(timer);
  }, [queued]);

  async function change(action: Action) {
    if (!settings || writing.current) return;
    writing.current = true;
    sequence.current++;
    setBusy(true);
    setQueued(false);
    try {
      if (action === 'subscribe') {
        setSettings(await enable(accountId, settings));
      } else if (settings.subscription) {
        const subscribed = await send(accountId, action, settings.subscription);
        if (action === 'test') setQueued(true);
        else {
          if (subscribed) throw new Error();
          await settings.subscription.unsubscribe();
          setSettings({ publicKey: settings.publicKey, subscription: null, subscribed: false,
            notice: Notification.permission === 'denied' ? denied : undefined });
        }
      }
    } catch (e) {
      setError(e instanceof PushError ? e.message : '未能确认推送状态，请重新检查。');
    } finally { writing.current = false; setBusy(false); }
  }

  if (!settings && !error) return null;
  const checked = settings?.subscribed === true;
  return <div className="shrink-0 px-4 pt-1 text-xs text-white/80">
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-2">
      <Button type="button" role="switch" aria-label="本机待办推送" aria-checked={checked}
        disabled={busy || !!error || !!settings?.notice && !checked} onClick={() => void change(checked ? 'unsubscribe' : 'subscribe')}
        className="inline-flex min-h-10 items-center gap-2 disabled:opacity-60">
        <Smartphone size={15} aria-hidden="true" />本机待办推送
        <span aria-hidden="true" className={'inline-flex h-4 w-7 items-center rounded-full p-0.5 ' + (checked ? 'justify-end bg-emerald-500/80' : 'bg-white/20')}>
          <span className="size-3 rounded-full bg-white" />
        </span>
      </Button>
      {error ? <Button type="button" className="min-h-10 text-cyan-200" onClick={refresh}>重新检查</Button>
        : checked && !settings?.notice && <Button type="button" disabled={busy || queued} onClick={() => void change('test')}
          className="min-h-10 text-cyan-200 disabled:opacity-55">10 秒后测试</Button>}
    </div>
    <p role="status" className={'whitespace-normal leading-5 ' + (error ? 'text-amber-200' : 'text-white/65')}>
      {error || settings?.notice || (queued && checked ? '测试已排队，约 10 秒后发送。' : '')}
    </p>
  </div>;
}
