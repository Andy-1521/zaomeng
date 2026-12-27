'use client';

import Pagination from "@/components/ui/Pagination";
import Button from "@/components/ui/Button";
import { useEffect, useState } from 'react';
import { AccountAvatar, AccountName } from './AccountIdentity';
import { accountRole, accountRoleLabels, type AccountRole } from "@/lib/accountIdentity";
import WorkspaceSelect from "./WorkspaceSelect";
import { dispatchWorkLinks } from "@/lib/dispatchPermissions";
import AdminDiamondEditor from './AdminDiamondEditor';
import PointsIconLabel from './PointsIconLabel';
import DiamondAmount from './DiamondAmount';
import type { DiamondBalance } from '@/lib/diamondWallet';
import { validPoints } from '@/lib/adminPointAdjustment';
import { showToast } from '@/lib/toast';

type Account = DiamondBalance & {id:string; username:string; email?:string|null; avatar?:string|null; inviteCode?:string|null; isVip?:boolean; points:number; isActive?:boolean; isAdmin:boolean; isDesigner:boolean; isReviewer:boolean; createdAt?:string};
const input = 'zaomeng-input min-w-0 rounded-lg px-3 py-2 text-sm';

const roleOptions = Object.entries(accountRoleLabels).filter(([role]) => role !== 'reviewer').map(([value,label]) => ({value,label}));

function UserDetail({user, adminId, back, onUpdate}: {user:Account; adminId:string; back:()=>void; onUpdate:(patch:Partial<Account>)=>void}) {
  const [editing,setEditing] = useState<'points'|'avatar'|null>(null);
  const [value,setValue] = useState('');
  const [reason,setReason] = useState('');
  const [expected,setExpected] = useState(user.points);
  const [requestId,setRequestId] = useState('');
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState('');
  const [pendingRole,setPendingRole] = useState<AccountRole|null>(null);
  const currentRole = accountRole(user);
  async function toggleInvite() {
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/admin/invite-code', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({userId:user.id,enabled:!user.inviteCode})
      });
      const result = await response.json();
      if (!result.success) throw new Error(result.message || '邀请码更新失败');
      onUpdate({inviteCode:result.data.inviteCode});
    } catch (error) {
      setError(error instanceof Error ? error.message : '邀请码更新失败');
    } finally { setSaving(false); }
  }
  function edit(field:'points'|'avatar') {
    setEditing(field); setExpected(user.points); setValue(field === 'points' ? String(user.points) : user.avatar || '');
    setReason(''); setError(''); setRequestId(crypto.randomUUID());
  }
  async function saveRole() {
    if (!pendingRole || pendingRole === currentRole || saving || user.id === adminId) return;
    setSaving(true); setError('');
    try {
      const response = await fetch('/api/admin/account-role', {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({targetUserId:user.id,role:pendingRole})});
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || '身份更新失败');
      const {isAdmin,isDesigner,isReviewer} = result.data;
      onUpdate({isAdmin,isDesigner,isReviewer});
      setPendingRole(null); showToast('账号身份已更新','success');
    } catch(e) { setError(e instanceof Error ? e.message : '操作失败'); } finally { setSaving(false); }
  }
  async function save() {
    if (!editing || saving) return;
    setSaving(true); setError('');
    try {
      const changes = editing === 'points' ? {points:Number(value),expected,reason:reason.trim(),requestId} : {avatar:value.trim()};
      const response = await fetch('/api/admin/update-user',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:user.id,...changes})});
      const result = await response.json();
      if (!response.ok || !result.success) {
        if (response.status === 409 && validPoints(result.currentPoints)) {
          onUpdate({points:result.currentPoints}); setExpected(result.currentPoints); setRequestId(crypto.randomUUID());
        }
        throw new Error(result.message || '保存失败，请重试');
      }
      onUpdate(result.data); setEditing(null); showToast('账户已更新','success');
    } catch(e) { setError(e instanceof Error ? e.message : '保存失败，请重试'); } finally { setSaving(false); }
  }
  async function copy(value:string) {
    try { await navigator.clipboard.writeText(value); showToast('已复制','success'); } catch {setError('复制失败，请手动复制');}
  }
  return <aside aria-label="用户详情" className="min-w-0 space-y-4 overflow-y-auto rounded-xl border border-white/12 bg-white/[0.045] p-4">
    <Button type="button" variant="secondary" className="lg:hidden" onClick={back}>← 返回用户列表</Button>
    <header className="flex items-center gap-3"><AccountAvatar account={user} size={46}/>
      <div className="min-w-0"><h2 className="break-all font-semibold"><AccountName name={user.username || user.id}/></h2><div className="flex flex-wrap gap-x-2 text-xs">{currentRole === 'user' && <span>{accountRoleLabels.user}</span>}
        {typeof user.isActive === 'boolean' && <span className={user.isActive ? 'text-emerald-200' : 'text-amber-200'}>{user.isActive ? '已启用' : '已停用'}</span>}</div></div></header>
    <dl className="space-y-2 text-xs">{[['UID',user.id],['邮箱',user.email]].map(([label,text]) => <div key={label}><dt className="text-white/55">{label}</dt>
      <dd>{text ? <Button title={'复制'+label} onClick={()=>void copy(text)} className="max-w-full break-all py-1 text-left hover:text-cyan-200">{text}</Button> : '未绑定'}</dd></div>)}
      <div><dt className="text-white/55">注册时间</dt><dd className="mt-1">{user.createdAt ? new Date(user.createdAt).toLocaleString('zh-CN') : '暂无记录'}</dd></div></dl>
    <section aria-label="积分余额" className="rounded-xl border border-white/10 p-3"><div className="flex flex-wrap items-center justify-between gap-2"><strong className="inline-flex items-center gap-2 text-sm">积分余额 <PointsIconLabel points={user.points} /></strong>
      <Button variant="secondary" disabled={saving} onClick={()=>edit('points')}>调整积分</Button></div></section>
    <AdminDiamondEditor key={user.id} userId={user.id} balance={user} canEdit={user.isActive !== false} onBalance={balance=>onUpdate({...balance,isVip:balance.vipCents>0})}/>
    <section aria-label="个人邀请码" className="border-t border-white/10 pt-3">
      <label className="flex items-center justify-between gap-3 text-sm font-semibold">个人邀请码
        <input type="checkbox" role="switch" aria-label="启用个人邀请码" checked={Boolean(user.inviteCode)} disabled={saving || user.isActive === false} onChange={()=>void toggleInvite()} className="h-5 w-5 accent-violet-400" />
      </label>
      {user.inviteCode && <p className="mt-2 font-mono text-sm text-violet-200">{user.inviteCode}</p>}
      <p className="mt-1 text-xs text-white/60">好友使用邀请码注册后，双方各得 5 普通钻石。</p>
    </section>
    <section aria-label="可用工作入口" className="border-t border-white/10 pt-3"><h3 className="mb-1 text-sm font-semibold">可用工作入口</h3>
      <p className="text-xs leading-5 text-white/65">{user.isActive === false ? "账号已停用" :
        [...dispatchWorkLinks(user).map(link => link.label), ...(user.isAdmin ? ["管理员后台"] : [])].join(" · ")}</p>
    </section>
    <section aria-label="账号身份" className="min-w-0 border-t border-white/10 pt-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">账号身份</h3>
        <WorkspaceSelect label="账号身份" value={pendingRole ?? currentRole} options={roleOptions} disabled={saving || user.id === adminId}
          className="min-w-28" onChange={value=>{setPendingRole(value === currentRole ? null : value as AccountRole);setError('');}}/>
      </div>
      {pendingRole !== null && <div className="mt-2 rounded-lg bg-white/[.045] p-2.5">
        <p role="status" className="break-words text-xs leading-5 text-white/80">将「{user.username || user.id}」从{accountRoleLabels[currentRole]}改为{accountRoleLabels[pendingRole]}？</p>
        <div className="mt-2 flex justify-end gap-2"><Button type="button" variant="secondary" disabled={saving} onClick={()=>{setPendingRole(null);setError('');}}>取消</Button>
          <Button type="button" variant="primary" disabled={saving} onClick={()=>void saveRole()}>{saving ? '正在保存…' : '确认更改'}</Button></div>
      </div>}
    </section>
    <section className="border-t border-white/10 pt-3"><h3 className="mb-2 text-sm font-semibold">账户设置</h3><div className="flex flex-wrap gap-2">
      <Button disabled={saving} variant="secondary" onClick={()=>edit('avatar')}>修改头像</Button></div></section>
    {editing && <form aria-label={editing === 'points' ? '调整积分' : '修改头像'} className="grid gap-3 rounded-xl border border-violet-300/30 p-3 text-sm" onSubmit={e=>{e.preventDefault();void save();}}>
      {editing === 'points' && <p className="text-xs text-white/65">当前余额 {expected} 积分</p>}
      <label className="grid gap-1">{editing === 'points' ? '目标积分余额' : '头像地址'}<input autoFocus disabled={saving} className={input} value={value}
        onChange={e=>{setValue(e.target.value);setRequestId(crypto.randomUUID());}} inputMode={editing === 'points' ? 'numeric' : 'url'}/></label>
      {editing === 'points' && <label className="grid gap-1">调整原因<textarea required maxLength={240} disabled={saving} rows={2} className={input} value={reason} onChange={e=>{setReason(e.target.value);setRequestId(crypto.randomUUID());}}/></label>}
      <div className="flex justify-end gap-2"><Button type="button" disabled={saving} variant="secondary" onClick={()=>{setEditing(null);setError('');}}>取消</Button>
        <Button variant="primary" disabled={saving || (editing === 'points' && (!/^\d+$/.test(value) || !validPoints(Number(value)) || Number(value)===expected || !reason.trim()))}>{saving ? '正在保存…' : '保存'}</Button></div>
    </form>}
    {error && <p role="alert" className="break-words text-sm text-rose-200">{error}</p>}
  </aside>;
}

export default function AdminUsersPanel({adminId}:{adminId:string}) {
  const [draft,setDraft] = useState('');
  const [query,setQuery] = useState({keyword:'',page:1});
  const [users,setUsers] = useState<Account[]>([]);
  const [total,setTotal] = useState(0);
  const [size,setSize] = useState(25);
  const [selection,setSelection] = useState<string|null>(null);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState('');
  const selected = users.find(u=>u.id===selection);
  const displayed = selected ?? users[0];
  useEffect(()=>{
    const controller = new AbortController();
    async function load() {
      setLoading(true);setError('');
      try {
        const params = new URLSearchParams({keyword:query.keyword,page:String(query.page)});
        const response = await fetch('/api/user/users?'+params,{cache:'no-store',signal:controller.signal});
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || '用户列表读取失败');
        if (!controller.signal.aborted) {setUsers(result.data);setTotal(result.total);setSize(result.pageSize);}
      } catch(e){if(!controller.signal.aborted){setError(e instanceof Error ? e.message : '用户列表读取失败');setUsers([]);}}
      finally {if(!controller.signal.aborted)setLoading(false);}
    }
    void load();return ()=>controller.abort();
  },[query]);
  const pages = Math.max(1,Math.ceil(total/size));
  function show(keyword:string,page:number) {setSelection(null);setQuery({keyword,page});}
  return <section aria-label="用户管理" className="grid min-h-0 min-w-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_320px]">
    <div className={(selected ? 'hidden lg:flex ' : 'flex ')+'min-h-0 min-w-0 flex-col gap-2'}>
      <form className="flex flex-wrap gap-2" onSubmit={e=>{e.preventDefault();show(draft.trim(),1);}}>
        <input type="search" aria-label="搜索用户名、邮箱或 UID" placeholder="用户名、邮箱或 UID" maxLength={255} className={input+' flex-1'} value={draft} onChange={e=>setDraft(e.target.value)}/>
        <Button variant="secondary">搜索</Button>{(draft || query.keyword) && <Button type="button" variant="secondary" onClick={()=>{setDraft('');show('',1);}}>重置</Button>}</form>
      <div aria-busy={loading} className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-white/12">
        {loading ? <p className="p-5 text-sm text-white/55">正在加载用户…</p> : error ? <p role="alert" className="p-5 text-sm">{error} <Button variant="secondary" onClick={()=>setQuery({...query})}>重试</Button></p>
         : users.length===0 ? <p className="p-5 text-sm text-white/55">未找到用户</p> : users.map(u=><Button type="button" key={u.id} aria-pressed={selection===u.id || (!selection && u===displayed) || undefined}
          onClick={()=>setSelection(u.id)} className={`flex w-full items-center gap-3 border-b border-white/[.08] px-3 py-3 text-left last:border-0 hover:bg-white/[.06] ${selection===u.id ? 'bg-violet-400/15' : u===displayed ? 'lg:bg-violet-400/15' : ''}`}>
          <AccountAvatar account={u} size={36}/>
          <span className="min-w-0 flex-1"><span className="block text-sm font-semibold"><AccountName name={u.username || u.id}/>{u.isActive === false && <small className="ml-2 text-amber-200">已停用</small>}</span><span className="block truncate text-xs text-white/55">{u.email || u.id}</span></span>
          <span className="grid shrink-0 justify-items-end gap-1 text-xs tabular-nums">
            <PointsIconLabel points={u.points} className="text-amber-200" />
            <span className="text-cyan-200"><DiamondAmount cents={u.ordinaryCents + u.vipCents}/></span>
          </span></Button>)}
      </div>
      <Pagination label="用户分页" summary={total+" 位用户"} page={query.page} pages={pages} hasNext={query.page < pages} loading={loading} onPage={next => show(query.keyword,next)}/>
    </div>
    {displayed ? <div className={(selected ? 'block' : 'hidden lg:block')+' min-h-0 min-w-0'}><UserDetail key={displayed.id} user={displayed} adminId={adminId} back={()=>setSelection(null)} onUpdate={patch=>setUsers(prev=>prev.map(u=>u.id===displayed.id ? {...u,...patch} : u))}/></div>
      : <div className="hidden items-center justify-center rounded-xl border border-dashed border-white/15 p-4 text-sm text-white/55 lg:flex">选择用户查看详情</div>}
  </section>;
}
