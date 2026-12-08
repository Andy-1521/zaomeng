"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import Button from "@/components/ui/Button";
import CloseButton from "@/components/ui/CloseButton";
import modal from "./FormDialog.module.css";

export type PositionGuide = { url: string; label: string; width: number; height: number };

export default function DispatchPositionPreview({ guide, images, close }: {
  guide: PositionGuide; images: string[]; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const image = images[index];
  function reset() { setZoom(1); setOffset({ x: 0, y: 0 }); }
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return <dialog ref={dialog} aria-label="稿图对位" className={modal.panel + " fixed inset-0 m-auto w-[min(33rem,94vw)] overflow-y-auto p-0"}
    onCancel={e => { e.preventDefault(); close(); }}>
    <header className={modal.header}><h2 className="mr-auto">稿图对位</h2><CloseButton aria-label="关闭稿图对位" onClick={close}/></header>
    <div className="space-y-3 px-4 pb-4">
      <div className="grid place-items-center rounded-xl bg-white p-2">
        <div className="relative max-w-full touch-none overflow-hidden" style={{ aspectRatio: guide.width / guide.height, width: `min(100%, ${52 * guide.width / guide.height}dvh)` }}
          onPointerDown={e => { if (!image) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current = {x:e.clientX,y:e.clientY,left:offset.x,top:offset.y}; }}
          onPointerUp={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}
          onPointerMove={e => {
            const start = drag.current;
            if (!start) return;
            const rect = e.currentTarget.getBoundingClientRect();
            setOffset({x:start.left + 100*(e.clientX-start.x)/rect.width, y:start.top + 100*(e.clientY-start.y)/rect.height});
          }}>
          {image && <Image src={image} alt="本单稿图" fill unoptimized draggable={false} className="pointer-events-none object-contain"
            style={{ transform: `translate(${offset.x}%, ${offset.y}%) scale(${zoom})` }}/>}
          <Image src={guide.url} alt={guide.label} fill unoptimized draggable={false} className="pointer-events-none object-contain"/>
        </div>
      </div>
      <p className="text-xs text-white/65">{guide.label}{image && " · 可拖动稿图对位"}</p>
      {image && <div className="flex items-center gap-3 text-xs"><label className="flex grow items-center gap-2">稿图缩放
        <input type="range" min="0.4" max="3" step="0.05" value={zoom} onChange={e => setZoom(Number(e.target.value))} className="min-w-0 flex-1 accent-violet-300"/></label>
        <Button type="button" className="zaomeng-ghost-button rounded-full px-3 py-1" onClick={reset}>复位</Button></div>}
      {images.length > 1 && <div className="flex gap-2 overflow-x-auto">{images.map((url,i) =>
        <Button key={i} type="button" aria-label={`查看第 ${i+1} 张稿图`} aria-pressed={i===index} onClick={() => {setIndex(i);reset();}}
          className="relative size-11 shrink-0 overflow-hidden rounded-md border border-white/15 aria-pressed:border-violet-300">
          <Image src={url} alt="" fill unoptimized className="object-cover"/></Button>)}</div>}
    </div>
  </dialog>;
}
