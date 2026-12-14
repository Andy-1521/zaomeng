"use client";

import { useId, useState } from "react";

type Props = {
  effect: File | null;
  psd: File | null;
  setEffect: (file: File) => void;
  setPsd: (file: File) => void;
  disabled?: boolean;
  psdOnly?: boolean;
};

export default function DispatchDraftFiles({effect, psd, setEffect, setPsd, disabled, psdOnly}: Props) {
  const id = useId();
  const [error, setError] = useState("");
  const [over, setOver] = useState(false);
  function select(files: File[], expected?: "psd" | "effect") {
    if (disabled || !files.length) return;
    const batch: Partial<Record<"psd" | "effect", File>> = {};
    for (const file of files) {
      const kind = /\.psd$/i.test(file.name) ? "psd" : "effect";
      if (psdOnly && kind !== 'psd') { setError('画面已确认，只能替换 PSD 文件'); return; }
      const max = kind === "psd" ? 120 : 15;
      if ((expected && kind !== expected) || (kind === "effect" && !/\.(png|jpe?g|webp)$/i.test(file.name))) {
        setError("请选择 PNG、JPG、WebP 效果图或 PSD 文件"); return;
      }
      if (batch[kind]) { setError("每次可选一张效果图和一个 PSD 文件"); return; }
      if (!file.size || file.size > max * 1024 * 1024) { setError("文件为空或超过 " + max + " MB"); return; }
      batch[kind] = file;
    }
    if (batch.effect) setEffect(batch.effect);
    if (batch.psd) setPsd(batch.psd);
    setError("");
  }
  return <div onDragOver={e => {if (e.dataTransfer.types.includes("Files")) {e.preventDefault(); e.stopPropagation(); setOver(!disabled);}}}
    onDragLeave={e => {if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);}}
    onDrop={e => {e.preventDefault(); e.stopPropagation(); setOver(false); select(Array.from(e.dataTransfer.files));}}
    className={'grid gap-2 rounded-lg sm:grid-cols-2 ' + (over ? 'ring-2 ring-indigo-300' : '')}>
    {(["effect","psd"] as const).map(kind => {
      if (psdOnly && kind === 'effect') return null;
      const file = kind === "effect" ? effect : psd;
      const title = kind === "effect" ? "效果图文件" : "PSD 文件";
      return <label key={kind} htmlFor={id+kind} className="relative grid min-w-0 cursor-pointer gap-1 rounded-lg border border-dashed border-white/25 px-3 py-2 text-sm focus-within:ring-2 focus-within:ring-indigo-300">
        <span>{title}</span>
        <span className="truncate text-xs text-white/65" title={file?.name}>{file?.name || ("点击或拖入 · " + (kind === "effect" ? "15 MB" : "120 MB"))}</span>
        <input className="sr-only" type="file" aria-label={title} id={id+kind} disabled={disabled}
          accept={kind === "effect" ? "image/png,image/jpeg,image/webp" : ".psd"} onChange={e => {
            select(Array.from(e.target.files ?? []), kind); e.target.value = "";
          }}/>
      </label>;
    })}
    {error && <p role="alert" className="text-xs text-rose-200 sm:col-span-2">{error}</p>}
  </div>;
}
