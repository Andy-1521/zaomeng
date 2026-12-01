import Image from "next/image";
import { useRef, useState, type ReactNode } from "react";

type Attachment = { url: string; name: string };

export function DispatchThumbnails({ files, onPreview, onRemove, cover = false, disabled = false }: {
  files: Attachment[];
  onPreview: (url: string, title: string) => void;
  onRemove?: (index: number) => void;
  cover?: boolean;
  disabled?: boolean;
}) {
  if (!files.length) return null;
  return <div className="flex flex-wrap gap-2">
    {files.map((file, index) => <div key={file.url + index} className="relative h-16 w-16">
      <button type="button" aria-label={`放大查看${file.name}`} title={file.name} onClick={() => onPreview(file.url, file.name)}
        className="relative block h-full w-full cursor-zoom-in overflow-hidden rounded-lg border border-white/15 bg-black/25 focus-visible:ring-2 focus-visible:ring-violet-300">
        <Image src={file.url} alt={file.name} fill sizes="64px" unoptimized className="object-contain" />
        {cover && index === 0 && <span className="absolute bottom-0 inset-x-0 bg-black/65 text-[10px] text-white">封面</span>}
      </button>
      {onRemove && <button type="button" aria-label={`移除${file.name}`} onClick={() => onRemove(index)} disabled={disabled}
        className="absolute -right-1 -top-1 grid h-5 w-5 place-items-center rounded-full border border-white/25 bg-[#28303c] text-xs text-white hover:bg-[#444e60] disabled:opacity-50">×</button>}
    </div>)}
  </div>;
}

export default function DispatchImageField({ label, files, limit, busy, onUpload, onPreview, onRemove, children, counter }: {
  label: string;
  files: Attachment[];
  limit: number;
  busy: boolean;
  onUpload: (files: File[]) => void;
  onPreview: (url: string, title: string) => void;
  onRemove: (index: number) => void;
  children?: ReactNode;
  counter?: string;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const disabled = busy || files.length >= limit;
  const main = !children;
  const hint = main ? "选择或拖入彩绘主图" : "选择或拖入附图";
  return <div className={`rounded-xl border px-3 py-2.5 transition focus-within:border-violet-300/45 ${dragging ? "border-violet-300 bg-violet-400/10" : "border-white/12 bg-white/[0.03]"}`}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = disabled ? "none" : "copy";
      setDragging(!disabled);
    }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={event => {
      event.preventDefault();
      setDragging(false);
      if (!disabled) onUpload(Array.from(event.dataTransfer.files));
    }}>
    {children}
    <DispatchThumbnails files={files} onPreview={onPreview} onRemove={onRemove} cover={main} disabled={busy} />
    <div className={`flex items-center justify-between gap-2 ${files.length || children ? "mt-2" : ""}`}>
      <button type="button" aria-label={`上传${label}`} disabled={disabled} onClick={() => picker.current?.click()}
        className={main ? "flex min-h-12 flex-1 items-center justify-center gap-2 rounded-lg border border-dashed border-white/20 px-3 text-sm text-white/70 hover:border-violet-300/55 disabled:opacity-45" : "inline-flex items-center gap-1.5 text-xs text-white/55 hover:text-white disabled:opacity-45"}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-4 w-4"><path d="M12 16V3m-5 5 5-5 5 5M4 16v4h16v-4" /></svg>
        {busy ? "请稍候…" : hint}
      </button>
      {counter && <span className="text-[10px] tabular-nums text-white/40">{counter}</span>}
    </div>
    <input ref={picker} type="file" multiple accept="image/*" aria-label={`选择${label}文件`} disabled={disabled} className="hidden"
      onChange={event => { const files = Array.from(event.target.files || []); event.target.value = ""; onUpload(files); }} />
  </div>;
}
