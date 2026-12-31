import FileAction from "@/components/ui/FileAction";
import Button from "@/components/ui/Button";
import { isRevisionPsd, REVISION_FILE_ACCEPT } from "@/lib/dispatchRevision";
import DispatchThumbnail from "./DispatchThumbnail";
import { useRef, useState, type PointerEvent, type ReactNode } from "react";

type Attachment = { url: string; name: string; previewUrl?: string | null };

export function PsdAttachment({ file }: { file: Attachment }) {
  return <div className="grid max-w-36 gap-1">
    <FileAction action="psd" compact href={file.url} download={file.name} aria-label={`下载 PSD ${file.name}`} />
    <span title={file.name} className="truncate text-xs text-white/65">{file.name}</span>
  </div>;
}

export function DispatchThumbnails({ files, onPreview, onRemove, onMove, cover = false, disabled = false }: {
  files: Attachment[];
  onPreview: (url: string, title: string) => void;
  onRemove?: (index: number) => void;
  onMove?: (from: number, to: number) => void;
  cover?: boolean;
  disabled?: boolean;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const blockClick = useRef(false);
  const [target, setTarget] = useState<number | null>(null);
  const sortable = Boolean(onMove && files.length > 1 && !disabled);

  function indexUnderPointer(event: PointerEvent) {
    const tile = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-image-position]");
    return tile && grid.current?.contains(tile) ? Number(tile.dataset.imagePosition) : null;
  }

  if (!files.length) return null;
  return <div ref={grid} className="flex flex-wrap gap-2">
    {files.map((file, index) => <div key={file.url + ":" + files.slice(0, index).filter(item => item.url === file.url).length}
      data-image-position={index} className={isRevisionPsd(file) ? "relative max-w-full" : "relative h-16 w-16"}>
      {isRevisionPsd(file) ? <PsdAttachment file={file} /> :
      <Button type="button" aria-label={`放大查看${file.name}`}
        aria-description={sortable ? `主图 ${index + 1}，共 ${files.length} 张。用左右方向键调整顺序，Home 键设为封面。` : undefined}
        title={sortable ? `${file.name} · 拖动排序，点击放大` : file.name}
        onPointerDown={event => {
          blockClick.current = false;
          if (!sortable || event.button !== 0 || !event.isPrimary) return;
          pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const drag = pointer.current;
          if (!drag || drag.id !== event.pointerId) return;
          if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
          drag.moved = true;
          setTarget(indexUnderPointer(event));
        }}
        onPointerUp={event => {
          const drag = pointer.current;
          if (!drag || drag.id !== event.pointerId) return;
          const to = indexUnderPointer(event);
          blockClick.current = drag.moved;
          pointer.current = null;
          setTarget(null);
          if (drag.moved && sortable && to !== null && to !== index) onMove?.(index, to);
        }}
        onLostPointerCapture={() => { pointer.current = null; setTarget(null); }}
        onKeyDown={event => {
          if (!sortable) return;
          const positions: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: files.length - 1 };
          const to = positions[event.key];
          if (typeof to !== "number") return;
          event.preventDefault();
          if (to >= 0 && to < files.length && to !== index) {
            const button = event.currentTarget;
            onMove?.(index, to);
            requestAnimationFrame(() => button.focus({ preventScroll: true }));
          }
        }}
        onClick={event => {
          if (!blockClick.current || event.detail === 0) onPreview(file.url, file.name);
          blockClick.current = false;
        }}
        className={`relative block h-full w-full select-none overflow-hidden rounded-lg border border-white/15 bg-black/25 focus-visible:ring-2 focus-visible:ring-violet-300 ${sortable ? "touch-none cursor-grab active:cursor-grabbing" : "cursor-zoom-in"} ${target === index ? "ring-2 ring-cyan-300" : ""}`}>
        <DispatchThumbnail preview={file.previewUrl} original={file.url} alt={file.name} loading="lazy" className="pointer-events-none absolute inset-0 h-full w-full object-contain" />
        {cover && index === 0 && <span className="absolute bottom-0 inset-x-0 bg-black/65 text-[10px] text-white">封面</span>}
      </Button>}
      {onRemove && <Button type="button" aria-label={`移除${file.name}`} onClick={() => onRemove(index)} disabled={disabled}
        className="absolute -right-1 -top-1 grid h-5 w-5 place-items-center rounded-full border border-white/25 bg-[#28303c] text-xs text-white hover:bg-[#444e60] disabled:opacity-50">×</Button>}
    </div>)}
  </div>;
}

export default function DispatchImageField({ label, files, limit, busy, onUpload, onPreview, onRemove, onMove, children, counter, footerAction, revisionFiles = false, pasteFiles = revisionFiles }: {
  label: string;
  files: Attachment[];
  limit: number;
  busy: boolean;
  onUpload: (files: File[]) => void;
  onPreview: (url: string, title: string) => void;
  onRemove: (index: number) => void;
  onMove?: (from: number, to: number) => void;
  children?: ReactNode;
  counter?: string;
  footerAction?: ReactNode;
  revisionFiles?: boolean;
  pasteFiles?: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const disabled = busy || files.length >= limit;
  const main = !children;
  const hint = main ? "选择或拖入彩绘主图" : "选择或拖入附图";
  const toolbar = (
    <div className={`flex items-center justify-between gap-2 ${files.length || children ? "mt-2" : ""}`}>
      <Button type="button" aria-label={`上传${label}`} disabled={disabled} onClick={() => picker.current?.click()}
        className={main ? "flex min-h-12 flex-1 items-center justify-center gap-2 rounded-lg border border-dashed border-white/20 px-3 text-sm text-white/70 hover:border-violet-300/55 disabled:opacity-45" : "inline-flex items-center gap-1.5 text-xs text-white/55 hover:text-white disabled:opacity-45"}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-4 w-4"><path d="M12 16V3m-5 5 5-5 5 5M4 16v4h16v-4" /></svg>
        {footerAction ? "上传附件" : busy ? "请稍候…" : hint}
      </Button>
      {footerAction || (counter && <span className="text-[10px] tabular-nums text-white/40">{counter}</span>)}
    </div>
  );
  return <>
  <div data-image-field={dragging ? 'dragging' : 'idle'} className={`rounded-lg border px-3 py-2.5 transition focus-within:border-violet-300/45 ${dragging ? "border-violet-300 bg-violet-400/10" : "border-white/12 bg-white/[0.03]"}`}
    onPaste={event => {
      if (!pasteFiles) return;
      const data = event.clipboardData;
      const pasted = data.files.length ? Array.from(data.files) :
        Array.from(data.items).filter(item => item.kind === "file").map(item => item.getAsFile()).filter((file): file is File => file !== null);
      if (pasted.length) {
        event.preventDefault();
        if (!busy) onUpload(pasted);
      }
    }}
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
    <DispatchThumbnails files={files} onPreview={onPreview} onRemove={onRemove} onMove={onMove} cover={main} disabled={busy} />
    {onMove && files.length > 1 && <p className="mt-2 text-[11px] text-white/55">拖动主图调整顺序，第一张为封面</p>}
    {footerAction && counter && <div className="mt-1 text-right text-[10px] tabular-nums text-white/40">{counter}</div>}
    {!footerAction && toolbar}
  </div>
  {footerAction && toolbar}
    <input ref={picker} type="file" multiple accept={revisionFiles ? REVISION_FILE_ACCEPT : "image/*"} aria-label={`选择${label}文件`} disabled={disabled} className="hidden"
      onChange={event => { const files = Array.from(event.target.files || []); event.target.value = ""; onUpload(files); }} />
  </>;
}
