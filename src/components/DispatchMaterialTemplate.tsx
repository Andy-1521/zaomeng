import Image from "next/image";
import { caseTemplates, standardMaterialTemplate, type MaterialTemplate } from "@/lib/dispatchTemplates";

type Props = {
  material: string; value?: MaterialTemplate | null; orderId?: string; allowDownload?: boolean; busy?: boolean;
  onSelect?: (value: MaterialTemplate | null) => void; onUpload?: (file: File) => void;
  onPreview: (url: string, title: string) => void;
};

export default function DispatchMaterialTemplate({ material, value, orderId, allowDownload, busy, onSelect, onUpload, onPreview }: Props) {
  const standard = standardMaterialTemplate(material);
  const uploaded = value && "key" in value ? value : null;
  const preset = value && "id" in value ? caseTemplates.find(item => item.material === material && item.id === value.id) : undefined;
  const title = uploaded?.name ?? preset?.filename;
  if (!material || (orderId && !title)) return null;
  const preview = preset && "/assets/case-templates/" + preset.id + ".jpg";
  const download = preset ? "/api/dispatch/templates?id=" + preset.id :
    orderId && uploaded && allowDownload ? "/api/dispatch/templates?order=" + encodeURIComponent(orderId) : null;

  const button = "inline-flex min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-xs font-medium transition-colors focus-visible:outline-violet-300";
  return <section aria-label="材质模板" className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-white/[.035] p-3">
    <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-3">
    {preview && <button type="button" aria-label="放大材质模板" onClick={() => onPreview(preview, material + " · " + preset.variant)}
      className="grid h-20 w-16 shrink-0 place-items-center overflow-hidden rounded-lg bg-white/90 focus-visible:outline-violet-300">
      <Image unoptimized src={preview} alt={material + "模板预览"} width={64} height={80} className="h-full w-full object-contain" /></button>}
    <div className="min-w-0 space-y-1.5">
      <h3 className="text-xs font-medium text-white/55">材质模板{uploaded ? " · 自行上传" : ""}</h3>
      {title && <p className="break-words text-sm font-semibold text-white/90 [overflow-wrap:anywhere]">{title}</p>}
      {preset && <p className="text-xs text-white/55">{preset.variant.startsWith("分层参考") && !preset.archived ? "供画师参考图层结构" : preset.variant}</p>}
    </div>
    </div>
    <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
        {download && <a href={download} className={button + " border-white/15 bg-white/[.04] text-white/85 hover:bg-white/10"}>
          <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4" /></svg>下载模板
        </a>}
        {onUpload && <label className={button + " relative cursor-pointer border-violet-300/25 bg-violet-400/10 text-violet-100 hover:bg-violet-400/20 focus-within:outline has-disabled:opacity-50"}>
          <svg aria-hidden="true" className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4m-4 4 4-4 4 4M4 16v4h16v-4" /></svg>
          {busy ? "处理中…" : title ? "替换 PSD" : "上传 PSD 模板"}
          <input aria-label="上传 PSD 模板" disabled={busy} type="file" accept=".psd" className="absolute inset-0 w-full cursor-pointer opacity-0"
            onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) onUpload(file); }} />
        </label>}
        {uploaded && onSelect && <button type="button" className={button + " border-white/10 text-white/65 hover:bg-white/10"} disabled={busy} onClick={() => onSelect(standard ? { id: standard.id } : null)}>
          {standard ? "恢复默认模板" : "移除"}</button>}
    </div>
  </section>;
}
