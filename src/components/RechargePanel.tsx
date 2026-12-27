'use client';

import Button from "@/components/ui/Button";
import { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { calculateRechargePoints, rechargeBonusPoints, RECHARGE_EXCHANGE_RATE, RECHARGE_PRESET_AMOUNTS } from '@/lib/recharge';
import styles from './RechargePanel.module.css';
import { diamondPackages, formatDiamonds } from '@/lib/diamondWallet';
import { showToast } from '@/lib/toast';
import { useUser } from '@/contexts/UserContext';
import DiamondIcon from './DiamondIcon';
import { VipShield } from './VipAvatarBadge';
import ContactAdminCard from './ContactAdminCard';

type RechargeOrder = { orderNumber: string; description: string; status: string; points: number; diamonds?: number };
type Entry = { reference_id: string; kind: string; ordinary_delta: number; vip_delta: number; list_cents: number };
const labels: Record<string, string> = { 'invite-reward': '邀请注册奖励', 'admin-adjust': '管理员调整钻石', redeem: '兑换码充值', exchange: '钻石换积分', dispatch: '派单', 'dispatch-refund': '派单退款', 'market-buy': '图市购买', 'market-sale': '图市收益' };
type Wallet = 'diamonds' | 'points';

function WalletIcon({ wallet }: { wallet: Wallet }) {
  return wallet === 'diamonds' ? <DiamondIcon className="h-4 w-4" /> : <Image src="/points-icon.png" width={16} height={16} alt="" />;
}

function VipBenefit({ amount }: { amount: number }) {
  const [open, setOpen] = useState(false);
  return <div className={styles.benefit} onPointerEnter={e => { if (e.pointerType === 'mouse') setOpen(true); }}
    onPointerLeave={e => { if (e.pointerType === 'mouse') setOpen(false); }}>
    <Button type="button" aria-label={amount + ' 钻的 VIP 权益'} aria-expanded={open}
      aria-describedby={open ? 'vip-tip-' + amount : undefined} onClick={() => setOpen(true)} onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)} onKeyDown={e => { if (e.key === 'Escape') setOpen(false); }}>
      <VipShield />
    </Button>
    {open && <span id={'vip-tip-' + amount} role="tooltip" className={styles.tooltip}>此档充入 VIP 余额。VIP 余额够付整单优惠价时，临摹画图享 VIP 价，图市买图享九折。</span>}
  </div>;
}

export default function RechargePanel({ onRechargeUpdated }: { onRechargeUpdated?: () => void | Promise<void> }) {
  const { user } = useUser();
  const [wallet, setWallet] = useState<Wallet>('diamonds');
  const diamonds = wallet === 'diamonds';
  const unit = diamonds ? '钻石' : '积分';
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
        body: JSON.stringify(mode === 'exchange' ? { amount: exchange, requestId: requestId.current } : { code: code.trim(), wallet }),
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


  const records = diamonds ? entries.map(entry => {
    const delta = Number(entry.ordinary_delta) + Number(entry.vip_delta);
    return {
      id: entry.kind + entry.reference_id,
      label: (labels[entry.kind] || entry.kind) + (entry.kind === 'redeem' && entry.vip_delta > 0 ? ' · VIP' : ''),
      value: (delta > 0 ? '+' : '') + formatDiamonds(delta) + ' 钻',
    };
  }) : orders.map(order => ({
    id: order.orderNumber, label: order.description + ' · ' + order.status,
    value: order.points.toLocaleString('zh-CN') + ' 积分',
  }));

  return <div className={styles.center} data-wallet={wallet}>
    <div className={styles.switcher} role="group" aria-label="充值账户">
      {(['diamonds', 'points'] as const).map(key =>
        <Button type="button" key={key} aria-pressed={wallet === key} disabled={busy}
          onClick={() => { if (key !== wallet) { setCode(''); setWallet(key); } }}>
          <WalletIcon wallet={key} />{key === 'diamonds' ? '钻石账户' : '积分账户'}
        </Button>
      )}
    </div>

    <section className={styles.account} aria-label={unit + '账户'}>
      <header className={styles.balance}>
        <div><p>可用{unit}</p><strong>{diamonds ? formatDiamonds(balance) : (user?.points || 0).toLocaleString('zh-CN')}</strong></div>
        <div className={styles.summary}>{diamonds ? <>
          <span>普通余额 <b>{formatDiamonds(user?.ordinaryCents || 0)} 钻</b></span>
          <span>VIP 余额 <b>{formatDiamonds(user?.vipCents || 0)} 钻</b></span>
        </> : <span>可用于 AI 生图、彩绘提取等工具</span>}</div>
      </header>

      <div className={styles.content}>
        {!diamonds && <form className={styles.exchange} onSubmit={e => { e.preventDefault(); void submit('exchange'); }}>
          <div className={styles.sectionHead}><h2>用钻石购买积分</h2><span>1 钻 = {RECHARGE_EXCHANGE_RATE} 积分</span></div>
          <div className={styles.conversion}>
            <label htmlFor="wallet-exchange"><span>支付钻石</span><span className={styles.quantity}><DiamondIcon /><input id="wallet-exchange" aria-label="使用钻石数量" inputMode="numeric" type="number" min="1" step="1" max="100000" value={amount} onChange={e => { requestId.current = ''; setAmount(e.target.value); }} /></span></label>
            <span aria-hidden="true" className={styles.flow}>→</span>
            <div><span>获得积分</span><output htmlFor="wallet-exchange" className={styles.quantity}><WalletIcon wallet="points" />{validExchange ? (exchange * RECHARGE_EXCHANGE_RATE).toLocaleString('zh-CN') : '—'}</output></div>
          </div>
          <div className={styles.exchangeFoot}><small>可用 {formatDiamonds(balance)} 钻 · {validExchange && balance < exchange * 100 ? '余额不足' : '优先使用普通余额'}</small>
            <Button variant="primary" className={styles.action} disabled={busy || !validExchange || balance < exchange * 100}>{busy ? '处理中…' : '确认购买'}</Button></div>
        </form>}
        <div className={styles.sectionHead}><h2>充值面额</h2>{!diamonds && <span>1 元兑 40 积分 · 商品待上架</span>}</div>
        <div className={diamonds ? styles.packs : styles.pointPacks}>
          {diamonds ? diamondPackages.map(pack => <div key={pack.amount} className={styles.pack}>
            <a href={pack.url} target="_blank" rel="noopener noreferrer" aria-label={'前往链动小铺购买 ' + pack.amount + ' 钻'}>
              <span className={styles.face}>{pack.amount.toLocaleString('zh-CN')} <small>钻</small></span>
              <span className={styles.price}>¥{pack.amount.toLocaleString('zh-CN')} <span aria-hidden="true">↗</span></span>
            </a>
            {pack.vip && <VipBenefit amount={pack.amount} />}
          </div>) : RECHARGE_PRESET_AMOUNTS.map(yuan => <div key={yuan} className={styles.unlisted}>
            <span className={styles.face}>{calculateRechargePoints(yuan).toLocaleString('zh-CN')} <small>积分</small></span>
            <span className={styles.price}>¥{yuan}</span>
            {rechargeBonusPoints(yuan) > 0 && <small className={styles.breakdown}>
              <span>基础 {(yuan * RECHARGE_EXCHANGE_RATE).toLocaleString('zh-CN')}</span><span>赠 {rechargeBonusPoints(yuan).toLocaleString('zh-CN')}</span>
            </small>}
            {rechargeBonusPoints(yuan) > 0 && <span className={styles.bonus} role="img" aria-label="加赠 20% 积分" title="此档积分已含 20% 加赠">
              <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M2 6h12v3H2zm1.5 3v5h9V9M8 6v8M8 6C4 6 3 5 3.5 3.5S7 2 8 6Zm0 0c4 0 5-1 4.5-2.5S9 2 8 6Z" /></svg>+20%
            </span>}
          </div>)}
        </div>

        <div className={styles.tools}>
          <form onSubmit={e => { e.preventDefault(); void submit('redeem'); }}>
            <label htmlFor="wallet-code">{unit}兑换码</label>
            <p>{diamonds ? <>在链动小铺已付款订单中，点击卡密旁的「复制」。确认当前账号后，每次粘贴一张完整卡密，点击「兑换到账」，再到下方「钻石明细」查看记录。 <a href="https://wzyp.cn/order" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2" title="用下单时的联系方式或订单号查询">查订单取卡 ↗</a></> : '已领取的积分兑换码可在这里使用。'}</p>
            <div className={styles.fields}><input id="wallet-code" value={code} onChange={e => setCode(e.target.value)} placeholder={'粘贴' + unit + '兑换码'} maxLength={64} autoComplete="off" required />
              <Button variant="primary" className={styles.action} disabled={busy || !code.trim()}>兑换到账</Button></div>
          </form>

        </div>
      </div>
    </section>
    <ContactAdminCard compact />
    <section className={styles.history}>
      <div className={styles.sectionHead}><h2>{diamonds ? '钻石明细' : '积分充值记录'}</h2><Button type="button" onClick={() => void loadHistory()}>刷新</Button></div>
      {historyError ? <p>记录暂时无法加载，请刷新。</p> : records.length === 0 ? <p>暂无{diamonds ? '钻石交易' : '积分充值'}记录</p> : records.map(row =>
        <div key={row.id} className={styles.row}><span>{row.label}</span><b>{row.value}</b></div>
      )}
    </section>
  </div>;
}
