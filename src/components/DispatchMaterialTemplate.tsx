import { useEffect, useState } from "react";
import DispatchPositionPreview, { type PositionGuide } from "./DispatchPositionPreview";
import FileAction from "@/components/ui/FileAction";
import Button from "@/components/ui/Button";
import Image from "next/image";
import { maxTemplateBytes, orderTemplatePreset, standardMaterialTemplate, type MaterialTemplate } from "@/lib/dispatchTemplates";

export async function uploadDispatchTemplate(file: File): Promise<{key:string; name:string}> {
  if (!/^.{1,150}\.psd$/i.test(file.name) || file.size > maxTemplateBytes) throw new Error('请选择 120 MB 内的 PSD 文件');
  const body = new FormData();
  body.append('file', file);
  const response = await fetch('/api/dispatch/templates', {method:'POST',body}).catch(() => {
    throw new Error('模板上传中断，请重新上传后再下单');
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.key || !result.name) throw new Error(result.message || '模板上传失败，请重试');
  return {key:result.key,name:result.name};
}

type Props = {
  images?: string[]; material: string; value?: MaterialTemplate | null; orderId?: string; allowDownload?: boolean; busy?: boolean;
  onSelect?: (value: MaterialTemplate | null) => void; onUpload?: (file: File) => void;
  onPreview: (url: string, title: string) => void;
};

export default function DispatchMaterialTemplate({ images = [], material, value, orderId, allowDownload, busy, onSelect, onUpload, onPreview }: Props) {
  const [comparing, setComparing] = useState(false);
  const standard = standardMaterialTemplate(material);
  const uploaded = value && "key" in value ? value : null;
  const preset = orderTemplatePreset(material, value);
  const title = uploaded?.name ?? preset?.filename;
  const customUrl = uploaded && (!orderId || allowDownload)
    ? "/api/dispatch/templates?preview=1&" + (orderId ? "order=" + encodeURIComponent(orderId) : "file=" + encodeURIComponent(uploaded.key.split("/").pop()!))
    : null;
  const [attempt, setAttempt] = useState(0);
  const [custom, setCustom] = useState<{ source: string; guide?: PositionGuide } | null>(null);
  useEffect(() => {
    if (!customUrl) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function load(source: string) {
      try {
        const response = await fetch(source, { signal: controller.signal });
        const width = Number(response.headers.get("X-Canvas-Width"));
        const height = Number(response.headers.get("X-Canvas-Height"));
        if (!response.ok || width <= 0 || height <= 0) throw new Error("Invalid template preview");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setCustom({ source, guide: { url: objectUrl, width, height, label: "原文件预览" } });
      } catch {
        if (!controller.signal.aborted) setCustom({ source });
      }
    }
    void load(customUrl);
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [customUrl, attempt]);
  if (!material || (orderId && !title)) return null;
  const loaded = custom && custom.source === customUrl ? custom : null;
  const guide = preset?.guide ?? loaded?.guide;
  const preview = guide?.url ?? (preset && "/assets/case-templates/" + preset.object.slice(0, 16) + ".jpg");
  const download = preset ? "/api/dispatch/templates?id=" + preset.id :
    orderId && uploaded && allowDownload ? "/api/dispatch/templates?order=" + encodeURIComponent(orderId) : null;

  const button = "inline-flex min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-xs font-medium transition-colors focus-visible:outline-violet-300";
  return <section aria-label="材质模板" className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-white/[.035] p-3">
    <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-3">
    {preview && <Button type="button" aria-label={guide ? "查看稿图对位" : "放大材质模板"} onClick={() => guide ? setComparing(true) : onPreview(preview, title ?? material)}
      className="grid h-20 w-16 shrink-0 place-items-center focus-visible:outline-violet-300">
      <Image unoptimized src={preview} alt={material + "模板预览"} width={64} height={80} className="max-h-20 max-w-16 bg-white object-contain" style={guide ? {
        width: Math.min(64, 80 * guide.width / guide.height), height: "auto", aspectRatio: guide.width / guide.height
      } : { width: "auto", height: "auto" }} /></Button>}
    <div className="min-w-0 space-y-1.5">
      <h3 className="text-xs font-medium text-white/55">{uploaded ? "优先使用上传的 PSD" : "PSD 分层参考"}</h3>
      <p className="break-words text-sm font-semibold text-white/90 [overflow-wrap:anywhere]">{title ?? "未使用模板"}</p>
      {customUrl && !guide && (loaded
        ? <Button type="button" className="text-xs text-violet-200 underline" onClick={() => { setCustom(null); setAttempt(value => value + 1); }}>预览暂不可用 · 重试</Button>
        : <span role="status" className="text-xs text-white/55">正在读取模板…</span>)}
      {guide && <Button type="button" onClick={() => setComparing(true)} className="text-xs text-violet-200 underline underline-offset-2">{guide.label} · 查看对位</Button>}
    </div>
    </div>
    <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
        {download && <FileAction action="template" href={download} />}
        {onUpload && <label className={button + " relative cursor-pointer border-violet-300/25 bg-violet-400/10 text-violet-100 hover:bg-violet-400/20 focus-within:outline has-disabled:opacity-50"}>
          <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4m-4 4 4-4 4 4M4 16v4h16v-4" /></svg>
          {busy ? "处理中…" : uploaded ? "替换 PSD" : "上传自己的 PSD"}
          <input aria-label="上传 PSD 模板" disabled={busy} type="file" accept=".psd" className="absolute inset-0 w-full cursor-pointer opacity-0"
            onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) onUpload(file); }} />
        </label>}
        {standard && !preset && onSelect && <Button type="button" className={button + " border-white/10 text-white/65 hover:bg-white/10"} disabled={busy} onClick={() => onSelect({ id: standard.id })}>
          恢复默认模板</Button>}
    </div>
    {guide && comparing && <DispatchPositionPreview guide={guide} images={images} close={() => setComparing(false)}/>}
  </section>;
}
