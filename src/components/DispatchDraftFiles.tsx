"use client";

import { useId, useState } from "react";
import { Trash2 } from "lucide-react";
import Button from "@/components/ui/Button";

type Kind = "effect" | "psd";
export type DraftErrors = Partial<Record<Kind, string>>;

type Props = {
  effect: File | null;
  psd: File | null;
  setEffect: (file: File | null) => void;
  setPsd: (file: File | null) => void;
  errors: DraftErrors;
  setErrors: (errors: DraftErrors) => void;
  disabled?: boolean;
  psdOnly?: boolean;
  imageOnly?: boolean;
};

export default function DispatchDraftFiles({effect, psd, setEffect, setPsd, errors, setErrors, disabled, psdOnly, imageOnly}: Props) {
  const id = useId();
  const [over, setOver] = useState(false);
  const setters = {effect: setEffect, psd: setPsd};
  function remove(kind: Kind) {
    setters[kind](null);
    const next = {...errors};
    delete next[kind];
    setErrors(next);
  }
  function select(files: File[], expected?: Kind) {
    if (disabled || !files.length) return;
    const batch: Record<Kind, File[]> = {effect: [], psd: []};
    for (const file of files) {
      const kind = expected ?? (imageOnly ? "effect" : psdOnly || /\.psd$/i.test(file.name) ? "psd" : "effect");
      batch[kind].push(file);
    }
    // A failed replacement must not leave the old file or unlock a partial submission.
    const next = {...errors};
    for (const kind of ["effect", "psd"] as const) {
      const selected = batch[kind];
      if (!selected.length) continue;
      const file = selected[0];
      const max = kind === "psd" ? 120 : 15;
      if (imageOnly && selected.some(f => /\.psd$/i.test(f.name))) next[kind] = "本单只需一张效果图，无需 PSD";
      else if (psdOnly && selected.some(f => !/\.psd$/i.test(f.name))) next[kind] = "画面已确认，只能替换 PSD 文件";
      else if (selected.length > 1) next[kind] = kind === "effect" ? "请选择一张效果图" : "请选择一个 PSD 文件";
      else if (kind === "psd" && !/\.psd$/i.test(file.name)) next[kind] = "请选择 PSD 文件";
      else if (kind === "effect" && !/\.(png|jpe?g|webp)$/i.test(file.name)) next[kind] = "请选择 PNG、JPG 或 WebP 效果图";
      else if (!file.size || file.size > max * 1024 * 1024) next[kind] = `文件为空或超过 ${max} MB`;
      else delete next[kind];
      setters[kind](next[kind] ? null : file);
    }
    setErrors(next);
  }
  return <div onDragOver={e => {if (e.dataTransfer.types.includes("Files")) {e.preventDefault(); e.stopPropagation(); setOver(!disabled);}}}
    onDragLeave={e => {if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);}}
    onDrop={e => {e.preventDefault(); e.stopPropagation(); setOver(false); select(Array.from(e.dataTransfer.files));}}
    className={`grid gap-2 rounded-lg ${psdOnly || imageOnly ? '' : 'sm:grid-cols-2'} ${over ? 'ring-2 ring-indigo-300' : ''}`}>
    {(["effect","psd"] as const).map(kind => {
      if (psdOnly && kind === 'effect') return null;
      if (imageOnly && kind === 'psd') return null;
      const file = kind === "effect" ? effect : psd;
      const title = kind === "effect" ? "效果图文件" : "PSD 文件";
      const removeLabel = kind === "effect" ? "移除效果图" : "移除 PSD";
      const error = errors[kind];
      return <div key={kind} className={`flex min-w-0 items-center rounded-lg border border-dashed pr-1 ${error ? 'border-rose-300/60' : 'border-white/25'}`}>
        <label htmlFor={id+kind} className="relative grid min-w-0 flex-1 cursor-pointer gap-1 rounded-lg px-3 py-2 text-sm focus-within:ring-2 focus-within:ring-indigo-300">
          <span>{title}</span>
          {error ? <span role="alert" id={id+kind+'-error'} className="text-xs text-rose-200">{error}</span>
            : <span className="truncate text-xs text-white/65" title={file?.name}>{file?.name || ("点击或拖入 · " + (kind === "effect" ? "15 MB" : "120 MB"))}</span>}
          <input className="sr-only" type="file" aria-label={title} id={id+kind} disabled={disabled}
            aria-invalid={!!error} aria-describedby={error ? id+kind+'-error' : undefined}
            accept={kind === "effect" ? "image/png,image/jpeg,image/webp" : ".psd"} onChange={e => {
              select(Array.from(e.target.files ?? []), kind); e.target.value = "";
            }}/>
        </label>
        {(file || error) && <Button type="button" variant="icon" className="size-9 shrink-0" disabled={disabled}
          aria-label={removeLabel} title={removeLabel} onClick={()=>remove(kind)}><Trash2 size={16}/></Button>}
      </div>;
    })}
  </div>;
}
