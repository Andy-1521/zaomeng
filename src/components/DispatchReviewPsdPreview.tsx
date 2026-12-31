"use client";

import FileAction from "@/components/ui/FileAction";
import Button from "@/components/ui/Button";
import { Eye, EyeOff, Folder, Layers, RotateCcw } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { ReviewLayer } from "@/lib/dispatchReviewPsd";
import market from "@/app/market/Market.module.css";
import ArtworkComparison, { type CanvasPlacement } from './ArtworkComparison';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import WorkspaceSelect from './WorkspaceSelect';

import styles from "./DispatchReviewPsdPreview.module.css";

type Layers = { layers: ReviewLayer[]; width: number; height: number };

function PreviewImage({ url, layer, doc }: { url: string; layer: ReviewLayer; doc: Layers }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const ratio = doc.width / doc.height;
  return <div className={styles.stage}>
    {failed ? <div className="p-3 text-center text-xs text-white/70"><p>此图层预览暂时无法显示。</p>
      <Button type="button" className="mt-2 underline" onClick={() => { setFailed(false); setAttempt(attempt + 1); }}>重试</Button></div>
      : <div className={styles.canvas + " " + market.checker} style={{width: `min(100cqw, ${ratio * 100}cqh)`, aspectRatio: ratio}}>
        <img src={attempt ? url + "&attempt=" + attempt : url} alt={layer.name + "预览图"} onError={() => setFailed(true)}
          style={{left: layer.left / doc.width * 100 + "%", top: layer.top / doc.height * 100 + "%",
            width: layer.width / doc.width * 100 + "%", height: layer.height / doc.height * 100 + "%"}} />
      </div>}
  </div>;
}

function useLayerFile(endpoint?: string) {
  const [result, setResult] = useState<{endpoint:string; doc:Layers} | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!endpoint) return;
    const source = endpoint;
    const controller = new AbortController();
    const request = async () => {
      try {
        setError("");
        const response = await fetch(source, { cache: "no-store", signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "PSD 图层暂时无法读取");
        if (!controller.signal.aborted) setResult({endpoint:source,doc:data});
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "PSD 图层暂时无法读取");
      }
    };
    void request();
    return () => controller.abort();
  }, [endpoint, attempt]);
  const doc = result && result.endpoint === endpoint ? result.doc : null;
  const status = error ? <div role="alert" className="py-3 text-xs text-amber-100">{error}
    <Button type="button" className="ml-2 underline" onClick={() => setAttempt(attempt + 1)}>重试</Button></div> : <p role="status" className="py-3 text-xs text-white/60">正在读取 PSD 图层…</p>;
  return {doc,status};
}

export function PsdLayerInspector({ endpoint, renderLayout }: {
  endpoint: string;
  renderLayout?: (selectedPreview: ReactNode, layerList: ReactNode) => ReactNode;
}) {
  const {doc,status} = useLayerFile(endpoint);
  const [selected, setSelected] = useState(0);
  if (!doc) return renderLayout ? renderLayout(null, status) : status;
  const composite: ReviewLayer = { id: 0, left: 0, top: 0, isGroup: false, parentId: null, name: "整图预览", width: doc.width, height: doc.height, visible: true, canPreview: true };
  const current = doc.layers.find(layer => layer.id === selected) ?? composite;
  const imageUrl = (id: number) => endpoint + (endpoint.includes("?") ? "&" : "?") + "layer=" + id;
  const children = new Map<number | null, ReviewLayer[]>();
  for (const layer of doc.layers) {
    const parentId = layer.parentId ?? null;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId)!.push(layer);
  }
  function row(layer: ReviewLayer): ReactNode {
    if (layer.isGroup) return <details key={layer.id} open={layer.visible}>
      <summary className={styles.group}>{layer.name || "未命名组"} <span className="text-white/45">· 组{layer.visible ? "" : " · 隐藏"}</span></summary>
      <div className={styles.children}>{children.get(layer.id)?.map(row)}</div>
    </details>;
    return <Button type="button" key={layer.id} className={market.layer} aria-pressed={selected === layer.id}
      disabled={!layer.canPreview} onClick={() => setSelected(layer.id)}>
      <span className={`${market.thumb} ${market.checker}`}>{layer.canPreview && <img src={imageUrl(layer.id)} loading="lazy" alt="" className="h-full w-full object-contain" />}</span>
      <span className="min-w-0"><strong>{layer.name || "未命名图层"}</strong>
        <small>{layer.width} × {layer.height}{layer.visible ? "" : " · 隐藏层"}{layer.canPreview ? "" : layer.width && layer.height ? " · 无独立预览" : " · 无独立像素"}</small></span>
    </Button>;
  }
  const groupCount = doc.layers.filter(layer => layer.isGroup).length;
  const preview = <figure className="min-w-0">
      <PreviewImage key={selected} url={imageUrl(selected)} layer={current} doc={doc} />
      <figcaption className="mt-1.5 flex flex-wrap justify-between gap-x-2 text-xs text-white/65"><span>{current.name}</span>
        <span>{selected !== 0 && `X ${current.left} · Y ${current.top} · `}{current.width} × {current.height} px</span></figcaption>
    </figure>;
  const list = <div className="min-w-0"><p className="mb-1.5 text-xs font-medium text-white/75">PSD 图层 · {doc.layers.length - groupCount} 层 · {groupCount} 组</p>
      <div role="group" aria-label="选择 PSD 图层" className="grid max-h-[min(42dvh,360px)] content-start gap-1 overflow-y-auto">
        {row(composite)}{children.get(null)?.map(row)}
      </div>
    </div>;
  return renderLayout ? renderLayout(selected === 0 ? null : preview, list) :
    <div className="mt-3 grid min-w-0 gap-3 md:grid-cols-[minmax(0,1.4fr)_minmax(175px,1fr)]">{preview}{list}</div>;
}

type Draft = {version:number; effectUrl?:string|null; psdUrl?:string|null};
type ReviewProps = {
  item: Draft & {jobId:string; title:string; sourceImageUrl:string; drafts:Draft[]; templateKind?:'custom'|'preset'};
  version:number;
};
type Source = {label:string; endpoint?:string; url?:string; effect?:boolean; customTemplate?:boolean};
type Selection = {solo:number; toggled:Set<number>};
const initial:Selection = {solo:0,toggled:new Set()};

function groupPaths(doc:Layers) {
  const paths = new Map<number,string[]>();
  for (const layer of doc.layers) {
    if (!layer.isGroup) continue;
    const parent = layer.parentId === null ? [] : paths.get(layer.parentId) ?? [];
    paths.set(layer.id, [...parent, layer.name.trim().normalize()]);
  }
  return paths.values();
}

function unmatchedTemplateGroups(template:Layers, draft:Layers) {
  // File-local IDs differ, and Photoshop permits repeated names under the same parent.
  const counts = new Map<string,number>();
  for (const path of groupPaths(draft)) {
    const key = JSON.stringify(path);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const missing:string[] = [];
  for (const path of groupPaths(template)) {
    const key = JSON.stringify(path);
    const remaining = counts.get(key) ?? 0;
    if (remaining) counts.set(key, remaining - 1);
    else missing.push(path.map(name=>name || '未命名组').join(' › '));
  }
  return missing;
}

function fitsStackBudget(layers:ReviewLayer[]) {
  // Review previews fit inside 960px. Bound both decoded pixels and requests per pane.
  if (layers.length > 64) return false;
  let pixels = 0;
  for (const {width,height} of layers) {
    const scale = Math.min(1, 960 / Math.max(width,height));
    pixels += Math.ceil(width * scale) * Math.ceil(height * scale);
  }
  return pixels <= 20 * 1024 * 1024;
}

function layerState(doc:Layers, selection:Selection) {
  const children = new Map<number|null,ReviewLayer[]>();
  const visible = new Set<number>();
  const byId = new Map<number,ReviewLayer>();
  const original = (layer:ReviewLayer) => layer.hidden===undefined ? layer.visible : !layer.hidden;
  for (const layer of doc.layers) {
    const parent = layer.parentId ?? null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(layer);
    byId.set(layer.id, layer);
    if (!selection.solo && original(layer)!==selection.toggled.has(layer.id) && (parent === null || visible.has(parent))) visible.add(layer.id);
  }
  for (let node=byId.get(selection.solo); node; node=node.parentId ? byId.get(node.parentId) : undefined) {
    visible.add(node.id);
  }
  const show = (layer:ReviewLayer) => visible.has(layer.id);
  function toggle(layer:ReviewLayer) {
    const toggled = new Set(selection.toggled);
    function set(node:ReviewLayer,value:boolean) {
      if (value===original(node)) toggled.delete(node.id);
      else toggled.add(node.id);
    }
    // The first eye click in solo mode edits what is on screen, not the previous stack.
    if (selection.solo) {
      for (const node of doc.layers) {
        if (node.parentId && !visible.has(node.parentId)) toggled.delete(node.id);
        else set(node,show(node));
      }
    }
    if (show(layer)) set(layer,false);
    else for (let node:ReviewLayer|undefined=layer; node; node=node.parentId ? byId.get(node.parentId) : undefined) {
      set(node,true);
    }
    return {solo:0,toggled};
  }
  const shown = doc.layers.filter(layer=>!layer.isGroup && layer.canPreview && show(layer));
  const edited = !selection.solo && selection.toggled.size>0;
  const overBudget = edited && !fitsStackBudget(shown);
  return {doc, children, show, toggle, selection, selected:byId.get(selection.solo),
    shown, overBudget, stack:edited && !overBudget,
  };
}
type LayerState = ReturnType<typeof layerState>;

function LayerCanvas({state,endpoint,placement}:{state:LayerState; endpoint:string; placement:CanvasPlacement}) {
  const [failed,setFailed] = useState(false);
  const [attempt,setAttempt] = useState(0);
  const {doc,selection,shown,stack,children,show} = state;
  const total = stack ? shown.length : 1;
  const [pending,setPending] = useState(total);
  if (failed) return <span className={styles.overlay}>图层加载失败<Button type="button" className="underline" onClick={()=>{
    setAttempt(attempt+1);setPending(total);setFailed(false);
  }}>重试</Button></span>;
  function image(layer?:ReviewLayer) {
    const location = layer ? {left:(layer.left ?? 0)/doc.width*100+'%',top:(layer.top ?? 0)/doc.height*100+'%',
      width:layer.width/doc.width*100+'%',height:layer.height/doc.height*100+'%'} : {width:'100%',height:'100%'};
    return <img key={layer?.id ?? 0} alt={(layer?.name ?? '整图')+'预览图'} draggable={false}
      src={`${endpoint}&layer=${layer?.id ?? 0}${attempt ? '&attempt='+attempt : ''}`}
      onLoad={()=>setPending(n=>Math.max(0,n-1))} onError={()=>setFailed(true)}
      style={{...location,opacity:stack ? layer?.opacity : 1}}/>;
  }
  // Admit one more image per completed request without changing Photoshop's paint order.
  const admitted = stack ? new Set(shown.slice(0, total - pending + 3).map(layer=>layer.id)) : null;
  function draw(parent:number|null):ReactNode {
    return children.get(parent)?.slice().reverse().map(layer=>show(layer) && (layer.isGroup
      ? <span key={layer.id} className={styles.compositeGroup} style={{opacity:layer.opacity}}>{draw(layer.id)}</span>
      : admitted?.has(layer.id) && image(layer)));
  }
  return <><div {...placement} aria-busy={pending>0}>{stack ? draw(null) : image(selection.solo ? shown[0] : undefined)}</div>
    {pending>0 && <span className={styles.overlay}>{stack ? `正在载入图层 ${total-pending}/${total}` : '预览加载中…'}</span>}
    {state.overBudget && !pending && <span className={styles.limit} role="status">叠图过大，当前为原始整图，未应用显隐。可单独查看图层。</span>}
    {stack && !shown.length && <span className={styles.overlay}>未显示像素层</span>}
  </>;
}

function LayerTree({state,change}:{state:LayerState;change:(next:Selection)=>void}) {
  const {children,selection,show,toggle,doc,selected} = state;
  function row(layer:ReviewLayer):ReactNode {
    const name=layer.name || (layer.isGroup?'未命名组':'未命名图层');
    const visible=show(layer), disabled=!layer.isGroup && !layer.canPreview;
    const eye = <Button type="button" disabled={disabled} aria-pressed={visible} title={visible?'隐藏':'显示'}
      aria-label={`${visible?'隐藏':'显示'}${name}`} onClick={()=>change(toggle(layer))}>
      {visible ? <Eye size={16}/> : <EyeOff size={16}/>}</Button>;
    return <div className={styles.row} key={layer.id}>{eye}
      {layer.isGroup ? <details open={layer.visible}>
        <summary><Folder size={15}/>{name}</summary>
        <div className={styles.children}>{children.get(layer.id)?.map(row)}</div>
      </details> : <Button type="button" aria-pressed={selection.solo===layer.id} disabled={disabled}
        title={selection.solo===layer.id?'退出单层':'单独查看'}
        onClick={()=>change({...selection,solo:selection.solo===layer.id?0:layer.id})}>
        <span>{name}</span><small>{disabled?'无独立像素':`${layer.width} × ${layer.height}`}</small>
      </Button>}
    </div>;
  }
  return <><div className={styles.summary} role="status">
    {selected ? `单层 · X ${selected.left} · Y ${selected.top}` : `${doc.width} × ${doc.height} · ${doc.layers.filter(l=>!l.isGroup).length} 层`}
    <Button type="button" onClick={()=>change(initial)} title="恢复文件原始显隐" aria-label="恢复文件原始显隐"
      disabled={!selection.solo && !selection.toggled.size}><RotateCcw size={16}/></Button>
  </div><div className={styles.tree} role="group" aria-label="选择 PSD 图层">{children.get(null)?.map(row)}</div></>;
}

function usePane(source:Source) {
  const {doc,status}=useLayerFile(source.endpoint);
  const [selection,change]=useState(initial);
  const state=doc ? layerState(doc,selection) : null;
  const key=`${source.endpoint}:${selection.solo}:${[...selection.toggled]}`;
  const label=source.label + (state?.selected ? ` · ${state.selected.name}` : state?.overBudget ? ' · 原始整图' : state?.stack ? ' · 临时叠图' : '');
  const endpoint=source.endpoint;
  const picture = !endpoint ? source : {label, effect:true, canvas:{size:doc ?? undefined,
    render:(placement:CanvasPlacement)=>state ? <LayerCanvas key={key} placement={placement} state={state} endpoint={endpoint}/> : status}};
  return {state,picture,change};
}

function ReviewLayers({item,version,close}:ReviewProps & {close:()=>void}) {
  const titleId = useId();
  const endpoint = (v:number)=>`/api/dispatch/reviews/psd-preview?jobId=${encodeURIComponent(item.jobId)}&version=${v}`;
  const options:Source[] = [];
  for (const d of [...item.drafts].reverse()) {
    if (d.version===version) continue;
    if (d.psdUrl) options.push({label:`V${d.version} 图层`,endpoint:endpoint(d.version)});
    else if (d.effectUrl) options.push({label:`V${d.version} 成稿`,url:d.effectUrl,effect:true});
  }
  if (item.templateKind) options.push({label:item.templateKind==='custom'?'当前客户模板':'当前通用模板',
    endpoint:`${endpoint(item.version)}&template=${item.templateKind}`,customTemplate:item.templateKind==='custom'});
  options.push({label:'订单原照',url:item.sourceImageUrl});
  const effect=item.drafts.find(d=>d.version===version)?.effectUrl ?? item.effectUrl;
  if (effect) options.push({label:'效果图',url:effect,effect:true});
  const [index,setIndex] = useState(0);
  const source=options[index] ?? options[0];
  const [left,setLeft]=useState(false);
  const reference=usePane(source);
  const current=usePane({label:`V${version} 本稿`,endpoint:endpoint(version)});
  const active=left ? reference : current;
  const before=reference.state?.doc, after=current.state?.doc;
  const mismatch=before && after && (before.width!==after.width || before.height!==after.height);
  const unmatched = useMemo(()=>source.customTemplate && before && after
    ? unmatchedTemplateGroups(before, after) : [], [source.customTemplate, before, after]);
  return <FormDialog className={`${modal.panel} ${modal.reviewPanel} ${styles.dialog}`} titleId={titleId} close={close}>
    <FormDialogHeader titleId={titleId} title="PSD 图层" close={close} closeLabel="关闭图层"
      actions={<WorkspaceSelect label="图层对照来源" value={String(index)}
        options={options.map(({label},i)=>({value:String(i),label}))}
        onChange={value=>{setIndex(Number(value));setLeft(false);reference.change(initial);}}/>}/>
    <div className={`${modal.body} ${styles.workspace}`}>
      <div className="min-w-0">
        <ArtworkComparison key={index} sources={[reference.picture]} result={current.picture}/>
        {mismatch && <p className={styles.caution} role="status">{source.label}与 V{version} 画布尺寸不同，请核对比例和印刷范围。</p>}
        {(reference.state?.stack || current.state?.stack) && <p className={styles.caution}>临时叠图仅供核对位置，不含蒙版、剪贴和混合效果。</p>}
      </div>
      <aside className={styles.inspector}>
        <div className={styles.tabs} role="group" aria-label="图层文件">
          {source.endpoint && <Button variant="segment" type="button" aria-pressed={left} onClick={()=>setLeft(true)}>{source.label}</Button>}
          <Button variant="segment" type="button" aria-pressed={!left} onClick={()=>setLeft(false)}><Layers size={15}/>V{version} 图层</Button>
        </div>
        {unmatched.length > 0 && <details className={styles.groupDiff}>
          <summary>客户模板有 {unmatched.length} 组未匹配</summary>
          <p>按名称和层级与 V{version} 对照，工艺辅助组可按需保留。</p>
          <ul aria-label={`V${version} 未匹配的模板分组`}>
            {unmatched.map((path,i)=><li key={i}>{path}</li>)}
          </ul>
        </details>}
        {active.state && <LayerTree key={left ? index : 'current'} state={active.state} change={active.change}/>}
      </aside>
    </div>
  </FormDialog>;
}

export default function DispatchReviewPsdPreview(props:ReviewProps & { contextLabel?: string }) {
  const [open,setOpen]=useState(false);
  return <><FileAction action="layers" compact title={props.contextLabel} onClick={()=>setOpen(true)} aria-haspopup="dialog"/>
    {open && <ReviewLayers key={`${props.version}:${props.item.version}`} {...props} close={()=>setOpen(false)}/>}
  </>;
}

export function DispatchPsdPreview({ endpoint, compact = false, children }: { endpoint: string; compact?: boolean; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className={compact ? "contents" : "my-3 flex flex-wrap items-center gap-x-4"}>
    <FileAction action="layers" compact onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={id} />
    {children}
    <div id={id} hidden={!open} className="w-full min-w-0">{open && <PsdLayerInspector key={endpoint} endpoint={endpoint} />}</div>
  </div>;
}
