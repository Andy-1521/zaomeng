"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Bookmark, Eye, FolderOpen, Layers, RotateCcw, Upload } from 'lucide-react';
import { formatDiamonds } from "@/lib/diamondWallet";
import { formatLabel, maxTemplateBytes, orderFormats, standardMaterialTemplate, templateSizeLimit, type MaterialTemplate } from "@/lib/dispatchTemplates";
import { uploadDispatchTemplate, useTemplateGuide } from './DispatchMaterialTemplate';
import DispatchPositionPreview from './DispatchPositionPreview';
import styles from './DispatchPublishControls.module.css';
import Button from "./ui/Button";
import FormDialog from './FormDialog';
import modal from './FormDialog.module.css';
import TemplateLibraryDialog, { useTemplateLibrary } from './TemplateLibraryDialog';
import { orderTemplateFile, type TemplateFile, type TemplateLibrary } from '@/lib/dispatchTemplateLibrary';

type TemplateChoice = {
  enabled: boolean;
  format: typeof orderFormats[number];
  custom?: Awaited<ReturnType<typeof uploadDispatchTemplate>>;
  error?: string;
  pendingDefault?: boolean;
};

function defaultFile(library: TemplateLibrary) {
  const item = library.items.find(entry => entry.key === library.defaultKey);
  return item ? orderTemplateFile(item) : null;
}

export function usePublishTemplate(initial?: TemplateChoice, active = true) {
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [format, changeFormat] = useState<TemplateChoice['format']>(initial?.format ?? orderFormats[0]);
  // undefined waits for the account default; null explicitly keeps the standard format.
  const [choice, setChoice] = useState<TemplateFile | null | undefined>(initial && !initial.pendingDefault ? initial.custom ?? null : undefined);
  const initialize = useCallback((library: TemplateLibrary) => {
    setChoice(previous => previous === undefined ? defaultFile(library) : previous);
  }, []);
  const store = useTemplateLibrary(active, initialize);
  const custom = choice ?? undefined;
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(initial?.error ?? '');
  const [oversized, setOversized] = useState(false);
  const limitTitle = useId();
  const closeLimit = () => setOversized(false);
  const limitDialog = oversized && <FormDialog titleId={limitTitle} close={closeLimit}
    className={`${modal.panel} ${modal.workspace} w-[min(360px,92vw)] p-5`}>
    <h2 id={limitTitle} className="text-base font-semibold">模板文件过大</h2>
    <p className="my-4 text-sm text-white/75">PSD 模板不能超过 {templateSizeLimit}，请重新选择文件。</p>
    <div className="flex justify-end"><Button type="button" variant="primary" onClick={closeLimit}>知道了</Button></div>
  </FormDialog>;
  const materialTemplate: MaterialTemplate = !enabled ? {imageOnly:true} : custom ?? {id:standardMaterialTemplate(format)!.id};
  const selection = enabled && custom
    ? {material:'自定义', materialTemplate, customMaterial:custom.name.slice(0,60)}
    : {material:format, materialTemplate};
  const preview = useTemplateGuide({material:selection.material, value:custom ?? materialTemplate});
  function select(file?: TemplateFile) {
    setChoice(file ? orderTemplateFile(file) : null);
    setError('');
  }
  function restore() { select(); }
  function setFormat(value: TemplateChoice['format']) { restore(); changeFormat(value); }
  function reset(newOrder = false) {
    setChoice(!newOrder && store.library ? defaultFile(store.library) : undefined);
    setError('');
    setEnabled(true); changeFormat(orderFormats[0]);
  }
  async function upload(file: File, onStart?: () => void) {
    if (file.size > maxTemplateBytes) { setOversized(true); return; }
    onStart?.();
    setUploading(true);
    restore();
    try { setChoice(await uploadDispatchTemplate(file)); }
    catch (err) { setError(err instanceof Error ? err.message : '模板上传失败，请重新上传'); }
    finally { setUploading(false); }
  }
  const pendingDefault = choice === undefined;
  return {...store, enabled, setEnabled, format, setFormat, custom, uploading, error, upload, restore, select, reset, selection, preview, limitDialog,
    pendingDefault, blocked: uploading || (enabled && (pendingDefault || Boolean(error) || preview.loading || preview.failed))};
}

export function TemplateField({ template, images, disabled }: {
  template: ReturnType<typeof usePublishTemplate>; images: string[]; disabled: boolean;
}) {
  const {enabled, format, custom, error, uploading} = template;
  const {guide, loading, failed, retry, download} = template.preview;
  const [open, setOpen] = useState(false);
  const [libraryView, setLibraryView] = useState<'list'|'save'>();
  const group = useId();
  const saved = template.library?.items.find(item => item.key === custom?.key);
  const firstTemplate = template.library?.items.length === 0 && !template.libraryError;
  const name = saved?.label ?? custom?.name ?? formatLabel(format);
  return <fieldset className={styles.template} disabled={disabled || uploading}>
    <div className={styles.layout}>
    <div className={styles.toolbar}>
      <label className={styles.toggle}><input type="checkbox" checked={enabled} onChange={e=>template.setEnabled(e.target.checked)}/>分层 PSD</label>
      {enabled && <div className={styles.tools}>
        {!!template.library?.items.length && <Button type="button" disabled={template.loadingLibrary} className={styles.libraryButton} aria-label="我的模板" title="我的模板"
          onClick={()=>setLibraryView('list')}><FolderOpen size={16}/><span>我的模板</span></Button>}
        <Button type="button" disabled={template.pendingDefault || loading || !!error || (!guide && !failed)} onClick={failed ? retry : () => setOpen(true)}
          aria-label={failed ? '重试预览' : `预览${custom ? '客户' : '通用'}模板 · ${name}`} title={name}>
          <Eye size={16}/>{loading || (template.loadingLibrary && template.pendingDefault) ? '读取中…' : failed ? '重试预览' : '预览模板'}
        </Button>
        <label><Upload size={16}/>{uploading ? '上传中…' : custom ? '替换模板' : '上传模板'}
          <input type="file" accept=".psd" aria-label="上传 PSD 模板" onChange={e=>{
            const file=e.currentTarget.files?.[0];e.currentTarget.value='';if(file) void template.upload(file);
          }}/>
        </label>
      </div>}
    </div>
    {enabled && template.libraryError && <p className="text-xs text-amber-200" role="alert">{template.libraryError}
      <Button type="button" className="ml-2 underline" onClick={template.reloadLibrary}>重试</Button>
      {template.pendingDefault && <Button type="button" className="ml-2 underline" onClick={template.restore}>本单使用通用模板</Button>}</p>}
    {enabled && failed && <p role="alert" className="text-xs text-rose-200">无法读取模板，请重试预览或替换文件</p>}
    {enabled && (custom || error ? <div className={styles.custom}>
      {error ? <span role="alert" className="text-rose-200">{error}</span> : <><Layers size={16}/><span className={styles.filename} title={custom?.name}>{name}</span></>}
      {custom && !saved && template.library && <Button type="button" variant={firstTemplate ? 'plain' : 'icon'} className={firstTemplate ? undefined : 'size-9'} disabled={!guide || loading || template.loadingLibrary}
        aria-label="保存为我的模板" title="保存为我的模板" onClick={()=>setLibraryView('save')}><Bookmark size={16}/>{firstTemplate && '保存模板'}</Button>}
      <Button type="button" onClick={template.restore} title="恢复通用模板" aria-label="恢复通用模板"><RotateCcw size={15}/>通用模板</Button>
    </div> : <div className={styles.presets} role="radiogroup" aria-label="通用模板">
      {orderFormats.map(value=><label key={value}><input type="radio" name={group} value={value} checked={format===value}
        onClick={()=>template.setFormat(value)} readOnly/>{formatLabel(value)}</label>)}
    </div>)}
    {enabled && !custom && !error && !uploading && <p className={styles.hint}>
      <span>通用模板：底色、元素各一层。</span>
      {firstTemplate && <span>上传自己的 PSD 模板，保存后可重复使用。</span>}
    </p>}
    </div>
    {enabled && libraryView && template.library && <TemplateLibraryDialog library={template.library} current={custom}
      save={libraryView==='save'} update={template.updateLibrary} select={template.select} close={()=>setLibraryView(undefined)}/>}
    {template.limitDialog}
    {open && guide && <DispatchPositionPreview guide={guide} images={images} title={name} download={download} close={()=>setOpen(false)}/>}
  </fieldset>;
}

export const deliveryTiers = [
  { hours: 24, name: "标准", color: "border-sky-300/30 bg-sky-400/12 text-sky-100" },
  { hours: 9, name: "加急", color: "border-amber-300/40 bg-amber-400/16 text-amber-100" },
  { hours: 3, name: "特急", color: "border-rose-300/40 bg-rose-400/18 text-rose-100" },
];

export function DeliveryTimeBadge({ hours }: { hours: number }) {
  const tier = deliveryTiers.find(tier => tier.hours === hours) ?? deliveryTiers[0];
  return <span data-hours={hours} className={`inline-flex items-center whitespace-nowrap rounded-md border px-2 py-1 text-[11px] font-semibold ${tier.color}`} title={`下单时效：${hours} 小时`}>{tier.name} {hours} 小时</span>;
}

export function DeliveryTierField({ hours, onChange }: { hours: number; onChange: (hours: number) => void }) {
  const group = useId();
  return <div role="radiogroup" aria-label="交付时效" className={styles.tiers}>
    {deliveryTiers.map(tier => <label key={tier.hours}>
      <input type="radio" name={group} checked={hours===tier.hours} value={tier.hours} onChange={()=>onChange(tier.hours)}/>
      {tier.name} {tier.hours} 小时
    </label>)}
  </div>;
}

export function ListingField({ checked, onChange, savings, disabled }: {
  checked: boolean; onChange: (checked: boolean) => void; savings: number; disabled: boolean;
}) {
  return <div className="relative mr-auto flex items-center gap-1">
    <label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs text-white/80">
      <input type="checkbox" className="size-4 shrink-0 accent-violet-400" checked={checked} disabled={disabled}
        onChange={event => onChange(event.target.checked)} />
      <span>允许平台使用成品{savings > 0 && <span className="whitespace-nowrap">（{checked ? '已省' : '可省'} {formatDiamonds(savings)} 钻）</span>}</span>
    </label>
    <UsageScopeHint />
  </div>;
}

function UsageScopeHint() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [open]);

  return <span ref={root} className="inline-flex"
    onPointerEnter={event => { if (event.pointerType === "mouse") setOpen(true); }}
    onPointerLeave={event => { if (event.pointerType === "mouse") setOpen(false); }}>
    <Button type="button" aria-label="查看成品使用范围" aria-describedby={open ? "dispatch-usage-scope" : undefined}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onClick={() => setOpen(true)}
      className="grid size-7 place-items-center rounded-full text-white/60 hover:text-white focus-visible:text-white">
      <span aria-hidden="true" className="grid size-4 place-items-center rounded-full border border-current text-[10px]">?</span>
    </Button>
    {open && <span id="dispatch-usage-scope" role="tooltip"
      className="absolute bottom-[calc(50%+0.875rem)] left-0 z-10 w-60 max-w-[calc(100vw-5rem)] rounded-lg border border-white/15 bg-[#222735] px-3 py-2 text-xs leading-5 text-white/85 shadow-lg">
      授权后，平台可从交付的素材和稿件（含 PSD，如有）中选稿，在图市展示、出售。
    </span>}
  </span>;
}
