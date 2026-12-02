import Image from "next/image";
import { caseTemplates, type MaterialTemplate } from "@/lib/dispatchTemplates";

type Props = {
  material: string; value?: MaterialTemplate | null; orderId?: string; allowDownload?: boolean; busy?: boolean;
  onSelect?: (value: MaterialTemplate | null) => void; onUpload?: (file: File) => void;
  onPreview: (url: string, title: string) => void;
};

export default function DispatchMaterialTemplate({ material, value, orderId, allowDownload, busy, onSelect, onUpload, onPreview }: Props) {
  const variants = caseTemplates.filter(item => item.material === material);
  const uploaded = value && "key" in value ? value : null;
  const preset = value && "id" in value ? variants.find(item => item.id === value.id) : undefined;
  const title = uploaded?.name ?? preset?.file;
  if (!material || (orderId && !title)) return null;
  const preview = preset && "/assets/case-templates/" + preset.id + ".jpg";
  const download = preset ? "/api/dispatch/templates?id=" + preset.id :
    orderId && uploaded && allowDownload ? "/api/dispatch/templates?order=" + encodeURIComponent(orderId) : null;

  return <section aria-label="材质模板" className="flex min-w-0 items-center gap-3 rounded-xl border border-white/10 bg-white/[.035] p-3">
    {preview && <button type="button" aria-label="放大材质模板" onClick={() => onPreview(preview, material + " · " + preset.variant)}
      className="grid h-20 w-16 shrink-0 place-items-center overflow-hidden rounded-lg bg-white/90 focus-visible:outline-violet-300">
      <Image unoptimized src={preview} alt={material + "模板预览"} width={64} height={80} className="h-full w-full object-contain" /></button>}
    <div className="min-w-0 flex-1 space-y-1.5">
      <h3 className="text-xs font-semibold text-white/85">材质模板{uploaded ? " · 自行上传" : ""}</h3>
      {title && <p className="break-all text-xs text-white/65">{title}</p>}
      {preset && (variants.length > 1 && onSelect ? <select aria-label="选择模板版本" disabled={busy} value={preset.id}
        onChange={event => onSelect({ id: event.target.value })} className="max-w-full rounded border border-white/15 bg-[#171825] px-2 py-1 text-xs">
        {variants.map(item => <option key={item.id} value={item.id}>{item.variant}</option>)}</select> :
        <p className="text-xs text-white/55">{preset.variant}</p>)}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-violet-200">
        {download && <a href={download}>下载模板</a>}
        {onUpload && <label className="relative inline-flex cursor-pointer rounded focus-within:outline">
          {busy ? "处理中…" : title ? "替换 PSD" : "上传 PSD 模板"}
          <input aria-label="上传 PSD 模板" disabled={busy} type="file" accept=".psd" className="absolute inset-0 w-full cursor-pointer opacity-0"
            onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) onUpload(file); }} />
        </label>}
        {uploaded && onSelect && <button type="button" disabled={busy} onClick={() => onSelect(variants[0] ? { id: variants[0].id } : null)}>
          {variants.length ? "恢复默认模板" : "移除"}</button>}
      </div>
    </div>
  </section>;
}
