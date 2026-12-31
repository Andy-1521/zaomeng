'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { LoaderCircle, Smartphone } from 'lucide-react';
import Button from '@/components/ui/Button';
import CloseButton from '@/components/ui/CloseButton';
import DesktopPushEntry from './DesktopPushEntry';
import DispatchPushPreferences, { PushSwitch } from './DispatchPushPreferences';

const endpoint = '/api/notifications/push';
const worker = '/dispatch-push.js';
type Action = 'subscribe' | 'unsubscribe' | 'test';
type Settings = { publicKey: string; subscription: PushSubscription | null; subscribed: boolean; notice?: string; admin: boolean };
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
  if (/iPhone/i.test(navigator.userAgent) && !matchMedia('(display-mode: standalone)').matches && !(navigator as Navigator & { standalone?: boolean }).standalone) {
    return '请在 Safari 中添加到主屏幕，再从主屏幕打开造梦，点右上角铃铛开启通知（iOS 16.4 及以上）。';
  }
  if (!navigator.serviceWorker || typeof window.Notification?.requestPermission !== 'function' || !window.PushManager) return '当前浏览器不支持推送，请换用系统浏览器。';
}

const denied = '通知权限已关闭，请在系统或浏览器设置中允许通知。';
const unavailable = '推送服务未响应，请检查网络或换用系统浏览器。';

// Bound each browser operation separately: a late permission or subscription must
// not resume the rest of the enrollment after the UI has already timed out.
async function bounded<T>(operation: Promise<T>, message: string, ms = 12000): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new PushError(message)), ms);
    })]);
  } finally { window.clearTimeout(timer); }
}

async function request(init: RequestInit) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(endpoint, { ...init, signal: controller.signal });
    return { response, result: await response.json() };
  } catch {
    throw new PushError('无法确认通知设置，请检查网络后重新检查。');
  } finally { window.clearTimeout(timer); }
}

async function send(accountId: string, action: Action | 'status', subscription: PushSubscription) {
  const { response, result } = await request({
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId, action, subscription: subscription.toJSON() }),
  });
  if (!response.ok || result.success !== true) {
    if (response.status === 409) throw new PushError('账号或订阅已变化，请核对登录账号和本机绑定。');
    if (response.status === 429) throw new PushError('操作频繁，请稍后再试。');
    throw new PushError(result.message || '推送设置未成功，请重试。');
  }
  if (action !== 'test' && typeof result.subscribed !== 'boolean') throw new Error();
  return result.subscribed === true;
}

async function readSettings(accountId: string): Promise<Settings | null> {
  const { response, result: data } = await request({ cache: 'no-store' });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok || !data.success) throw new Error();
  if (!data.enabled) return null;
  if (data.accountId !== accountId || !data.publicKey) throw new Error();
  const base = { publicKey: String(data.publicKey), admin: data.audience === 'admin' };
  const notice = deviceNotice();
  if (notice) return { ...base, notice, subscribed: false, subscription: null };
  const registration = await bounded(navigator.serviceWorker.getRegistration('/'), unavailable);
  const subscription = registration ? await bounded(registration.pushManager.getSubscription(), unavailable) : null;
  const blocked = Notification.permission === 'denied' ? denied : undefined;
  if (!subscription) return { ...base, subscription, subscribed: false, notice: blocked };
  if (registration?.active?.scriptURL !== new URL(worker, location.origin).href) {
    throw new PushError('本机已有其他推送服务，未更改订阅。');
  }
  const subscribed = await send(accountId, 'status', subscription);
  const stale = subscribed && (!matchesKey(subscription, base.publicKey) || Notification.permission !== 'granted');
  return { ...base, subscription, subscribed, notice: stale ? '订阅已失效，请关闭后重新开启。' : blocked };
}

async function enable(accountId: string, { publicKey, admin }: Settings, progress: (message: string) => void) {
  // Safari requires the permission prompt to start directly in the tap handler.
  if (Notification.permission !== 'granted') {
    progress('等待通知授权，请在浏览器提示中选择“允许”。');
    const answer = await bounded(Notification.requestPermission(), '未收到授权结果。若未弹窗，请用系统浏览器打开后重试。', 20000);
    if (answer !== 'granted') throw new PushError(answer === 'denied' ? denied : '未允许通知，推送未开启。');
  }
  progress('正在启动本机通知服务…');
  const registration = await bounded(navigator.serviceWorker.register(worker, { scope: '/' })
    .then(() => navigator.serviceWorker.ready), '推送服务启动超时，请重试。', 15000);
  if (registration.active?.scriptURL !== new URL(worker, location.origin).href) throw new Error();
  progress('正在连接推送服务…');
  const manager = registration.pushManager;
  let subscription = await bounded(manager.getSubscription(), unavailable);
  if (subscription) {
    const mine = await send(accountId, 'status', subscription);
    if (!matchesKey(subscription, publicKey)) {
      if (mine || !await bounded(subscription.unsubscribe(), unavailable)) throw new Error();
      subscription = null;
    }
  }
  subscription ??= await bounded(manager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }), unavailable);
  progress('正在保存本机通知设置…');
  if (!matchesKey(subscription, publicKey) || !await send(accountId, 'subscribe', subscription)) throw new Error();
  return { publicKey, admin, subscription, subscribed: true };
}

type PushProps = { accountId: string; dismiss?: () => void; placement?: 'center' | 'order' | 'receipt' | 'setup' };

export default function DispatchPushSettings({ accountId, dismiss, placement = 'center' }: PushProps) {
  const [device, setDevice] = useState<'phone' | 'desktop'>();
  useEffect(() => {
    // A narrow desktop window is not a phone; a phone in landscape still is.
    const ua = navigator.userAgent;
    if (/\biPhone\b|\bAndroid\b.*\bMobile\b/i.test(ua)) setDevice('phone');
    else if (!/iPad|Android/i.test(ua) && !(/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) setDevice('desktop');
  }, []);
  if (device === 'phone') return <PhoneSettings accountId={accountId} dismiss={dismiss} placement={placement}/>;
  if (device !== 'desktop' || placement === 'setup') return null;
  return <DesktopPushEntry accountId={accountId} placement={placement} dismiss={dismiss}/>;
}

function PhoneSettings({ accountId, dismiss, placement }: PushProps) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const busy = !!progress;
  const [queued, setQueued] = useState(false);
  const writing = useRef(false);
  const sequence = useRef(0);
  const refresh = useCallback(() => {
    if (writing.current) return;
    const id = ++sequence.current;
    void readSettings(accountId).then(current => {
      if (id === sequence.current) {
        setSettings(current);
        setError(!current && placement === 'setup' ? '当前账号暂不可用，请检查登录账号或稍后再试。' : '');
      }
    }, e => {
      if (id === sequence.current) setError(e instanceof PushError ? e.message : '无法读取手机通知设置。');
    });
  }, [accountId, placement]);
  useEffect(() => {
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('dispatchPushChanged', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('dispatchPushChanged', refresh);
    };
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
    if (action !== 'subscribe') setProgress(action === 'test' ? '正在安排测试通知…' : '正在关闭本机通知…');
    setQueued(false);
    try {
      if (action === 'subscribe') {
        setSettings(await enable(accountId, settings, setProgress));
      } else if (settings.subscription) {
        const subscribed = await send(accountId, action, settings.subscription);
        if (action === 'test') setQueued(true);
        else {
          if (subscribed) throw new Error();
          await bounded(settings.subscription.unsubscribe(), unavailable);
          setSettings({ ...settings, subscription: null, subscribed: false,
            notice: Notification.permission === 'denied' ? denied : undefined });
        }
      }
      if (action !== 'test') window.dispatchEvent(new Event('dispatchPushChanged'));
    } catch (e) {
      setError(e instanceof PushError ? e.message : e instanceof DOMException && e.name === 'NotAllowedError'
        ? denied : action === 'subscribe' ? '无法开启，请检查通知权限或换用系统浏览器。' : '未能确认推送状态，请重新检查。');
    } finally { writing.current = false; setProgress(''); }
  }

  if (!settings && !error) return null;
  const checked = settings?.subscribed === true;
  const receipt = placement === 'receipt';
  return <div className={'shrink-0 text-left text-xs text-white/80 '+(receipt ? 'border-t border-white/10 px-5 pt-1 pb-3' : dismiss ? 'mb-3 border-b border-white/10 pb-2' : 'px-4 pt-1')}>
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-2">
      <Button type="button" role="switch" aria-label="手机通知" aria-checked={checked} aria-busy={busy}
        disabled={busy || !!error || !!settings?.notice && !checked} onClick={() => void change(checked ? 'unsubscribe' : 'subscribe')}
        className={'inline-flex min-h-10 items-center gap-2 disabled:opacity-60 '+(receipt && !checked ? 'w-full justify-between' : '')}>
        <span className="inline-flex items-center gap-2">{busy ? <LoaderCircle size={15} aria-hidden="true" className="animate-spin"/> : <Smartphone size={15} aria-hidden="true" />}手机通知</span>
        <PushSwitch checked={checked}/>
      </Button>
      {error ? <Button type="button" className="ml-auto min-h-10 text-cyan-200" onClick={refresh}>重新检查</Button>
        : checked && !settings?.notice && <Button type="button" disabled={busy || queued} onClick={() => void change('test')}
          className="ml-auto min-h-10 text-cyan-200 disabled:opacity-55">10 秒后测试</Button>}
      {placement === 'center' && settings && <div className={checked || error ? '' : 'ml-auto'}><DispatchPushPreferences accountId={accountId}/></div>}
      {dismiss && <CloseButton aria-label="收起手机通知设置" onClick={dismiss}/>}
    </div>
    <p role="status" className={'whitespace-normal leading-5 ' + (error ? 'text-amber-200' : 'text-white/65')}>
      {progress || error || settings?.notice || (queued && checked ? '测试已排队，约 10 秒后发送。' :
        checked && placement === 'center' ? null : settings?.admin ? '本机接收加急、临期和订单待办提醒' : '作品和修改稿交付时通知本机')}
    </p>
  </div>;
}
