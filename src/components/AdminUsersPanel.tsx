'use client';

import Button from "@/components/ui/Button";
import { useEffect, useState } from 'react';
import { AccountAvatar, AccountName } from './AccountIdentity';
import { dispatchWorkLinks } from "@/lib/dispatchPermissions";
import AdminDiamondEditor from './AdminDiamondEditor';
import { validPoints } from '@/lib/adminPointAdjustment';
import { showToast } from '@/lib/toast';

type Account = {id:string; username:string; email?:string|null; avatar?:string|null; isVip?:boolean; points:number; isActive?:boolean; isAdmin:boolean; isDesigner:boolean; isReviewer:boolean; createdAt?:string};
const button = 'rounded-lg border border-white/15 px-3 py-2 text-xs text-white/80 hover:bg-white/10 disabled:opacity-40';
const input = 'zaomeng-input min-w-0 rounded-lg px-3 py-2 text-sm';

function UserDetail({user, adminId, back, onUpdate}: {user:Account; adminId:string; back:()=>void; onUpdate:(patch:Partial<Account>)=>void}) {
  const [editing,setEditing] = useState<'points'|'avatar'|null>(null);
  const [value,setValue] = useState('');
  const [reason,setReason] = useState('');
  const [expected,setExpected] = useState(user.points);
  const [requestId,setRequestId] = useState('');
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState('');
  function edit(field:'points'|'avatar') {
    setEditing(field); setExpected(user.points); setValue(field === 'points' ? String(user.points) : user.avatar || '');
    setReason(''); setError(''); setRequestId(crypto.randomUUID());
  }
  async function changeRole(field:'isAdmin'|'isDesigner'|'isReviewer') {
    const next = !user[field];
    if (!confirm('确认' + (next ? '设置' : '取消') + user.username + '的' + (field === 'isAdmin' ? '管理员' : field === 'isReviewer' ? '审核员' : '画师') + '身份？')) return;
    setSaving(true); setError('');
    try {
      const response = await fetch('/api/admin/' + (field === 'isAdmin' ? 'set-admin' : field === 'isReviewer' ? 'set-reviewer' : 'set-designer'), {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({targetUserId:user.id,[field]:next})});
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || '操作失败');
      onUpdate({[field]:next}); showToast('用户角色已更新','success');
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
    <Button type="button" className={button+' lg:hidden'} onClick={back}>← 返回用户列表</Button>
    <header className="flex items-center gap-3"><AccountAvatar account={user} size={46}/>
      <div className="min-w-0"><h2 className="break-all font-semibold"><AccountName name={user.username || user.id} account={user}/></h2><div className="flex flex-wrap gap-x-2 text-xs">{!user.isAdmin && !user.isReviewer && !user.isDesigner && <span>普通用户</span>}
        {typeof user.isActive === 'boolean' && <span className={user.isActive ? 'text-emerald-200' : 'text-amber-200'}>{user.isActive ? '已启用' : '已停用'}</span>}</div></div></header>
    <dl className="space-y-2 text-xs">{[['UID',user.id],['邮箱',user.email]].map(([label,text]) => <div key={label}><dt className="text-white/55">{label}</dt>
      <dd>{text ? <Button title={'复制'+label} onClick={()=>void copy(text)} className="max-w-full break-all py-1 text-left hover:text-cyan-200">{text}</Button> : '未绑定'}</dd></div>)}
      <div><dt className="text-white/55">注册时间</dt><dd className="mt-1">{user.createdAt ? new Date(user.createdAt).toLocaleString('zh-CN') : '暂无记录'}</dd></div></dl>
    <section className="rounded-xl border border-white/10 p-3"><div className="flex flex-wrap items-center justify-between gap-2"><strong className="text-sm">积分余额 {user.points}</strong>
      <Button className={button} disabled={saving} onClick={()=>edit('points')}>调整积分</Button></div></section>
    <AdminDiamondEditor key={user.id} userId={user.id} onSaved={balance=>onUpdate({isVip:balance.vipCents>0})}/>
    <section aria-label="可用工作入口" className="border-t border-white/10 pt-3"><h3 className="mb-1 text-sm font-semibold">可用工作入口</h3>
      <p className="text-xs leading-5 text-white/65">{user.isActive === false ? "账号已停用" :
        [...dispatchWorkLinks(user).map(link => link.label), ...(user.isAdmin ? ["管理员后台"] : [])].join(" · ")}</p>
    </section>
    <section className="border-t border-white/10 pt-3"><h3 className="mb-2 text-sm font-semibold">账户设置</h3><div className="flex flex-wrap gap-2"><Button disabled={saving} className={button} onClick={()=>edit('avatar')}>修改头像</Button>
      {user.id !== adminId && !user.isAdmin && <Button disabled={saving} className={button} onClick={()=>void changeRole('isDesigner')}>{user.isDesigner ? '取消画师' : '设为画师'}</Button>}
      {user.id !== adminId && !user.isAdmin && <Button disabled={saving} className={button} onClick={()=>void changeRole('isReviewer')}>{user.isReviewer ? '取消审核员' : '设为审核员'}</Button>}
      {user.id !== adminId && <Button disabled={saving} className={button} onClick={()=>void changeRole('isAdmin')}>{user.isAdmin ? '取消管理员' : '设为管理员'}</Button>}</div></section>
    {editing && <form aria-label={editing === 'points' ? '调整积分' : '修改头像'} className="grid gap-3 rounded-xl border border-violet-300/30 p-3 text-sm" onSubmit={e=>{e.preventDefault();void save();}}>
      {editing === 'points' && <p className="text-xs text-white/65">当前余额 {expected} 积分</p>}
      <label className="grid gap-1">{editing === 'points' ? '目标积分余额' : '头像地址'}<input autoFocus disabled={saving} className={input} value={value}
        onChange={e=>{setValue(e.target.value);setRequestId(crypto.randomUUID());}} inputMode={editing === 'points' ? 'numeric' : 'url'}/></label>
      {editing === 'points' && <label className="grid gap-1">调整原因<textarea required maxLength={240} disabled={saving} rows={2} className={input} value={reason} onChange={e=>{setReason(e.target.value);setRequestId(crypto.randomUUID());}}/></label>}
      <div className="flex justify-end gap-2"><Button type="button" disabled={saving} className={button} onClick={()=>{setEditing(null);setError('');}}>取消</Button>
        <Button className={button} disabled={saving || (editing === 'points' && (!/^\d+$/.test(value) || !validPoints(Number(value)) || Number(value)===expected || !reason.trim()))}>{saving ? '正在保存…' : '保存'}</Button></div>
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
        <Button className={button}>搜索</Button>{(draft || query.keyword) && <Button type="button" className={button} onClick={()=>{setDraft('');show('',1);}}>重置</Button>}</form>
      <div aria-busy={loading} className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-white/12">
        {loading ? <p className="p-5 text-sm text-white/55">正在加载用户…</p> : error ? <p role="alert" className="p-5 text-sm">{error} <Button className={button} onClick={()=>setQuery({...query})}>重试</Button></p>
         : users.length===0 ? <p className="p-5 text-sm text-white/55">未找到用户</p> : users.map(u=><Button type="button" key={u.id} aria-pressed={selection===u.id || (!selection && u===displayed) || undefined}
          onClick={()=>setSelection(u.id)} className={`flex w-full items-center gap-3 border-b border-white/[.08] px-3 py-3 text-left last:border-0 hover:bg-white/[.06] ${selection===u.id ? 'bg-violet-400/15' : u===displayed ? 'lg:bg-violet-400/15' : ''}`}>
          <AccountAvatar account={u} size={36}/>
          <span className="min-w-0 flex-1"><span className="block text-sm font-semibold"><AccountName account={u} name={u.username || u.id}/>{u.isActive === false && <small className="ml-2 text-amber-200">已停用</small>}</span><span className="block truncate text-xs text-white/55">{u.email || u.id}</span></span>
          <span className="shrink-0 text-right text-xs"><span className="text-amber-200">{u.points} 积分</span></span></Button>)}
      </div>
      <nav aria-label="用户分页" className="flex flex-wrap items-center justify-between gap-2 text-xs text-white/60"><span>{total} 位用户 · {query.page} / {pages} 页</span>
        <div className="flex gap-1"><Button className={button} disabled={loading || query.page===1} onClick={()=>show(query.keyword,query.page-1)}>上一页</Button>
          <Button className={button} disabled={loading || query.page>=pages} onClick={()=>show(query.keyword,query.page+1)}>下一页</Button></div></nav>
    </div>
    {displayed ? <div className={(selected ? 'block' : 'hidden lg:block')+' min-h-0 min-w-0'}><UserDetail key={displayed.id} user={displayed} adminId={adminId} back={()=>setSelection(null)} onUpdate={patch=>setUsers(prev=>prev.map(u=>u.id===displayed.id ? {...u,...patch} : u))}/></div>
      : <div className="hidden items-center justify-center rounded-xl border border-dashed border-white/15 p-4 text-sm text-white/55 lg:flex">选择用户查看详情</div>}
  </section>;
}
