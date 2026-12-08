"use client";

import Image from "next/image";
import { useId, useRef, useState } from "react";
import Button from "@/components/ui/Button";
import FormDialog, { FormDialogHeader } from "./FormDialog";
import modal from "./FormDialog.module.css";

export type PositionGuide = { url: string; label: string; width: number; height: number };

export default function DispatchPositionPreview({ guide, images, close }: {
  guide: PositionGuide; images: string[]; close: () => void;
}) {
  const titleId = useId();
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const image = images[index];
  function reset() { setZoom(1); setOffset({ x: 0, y: 0 }); }
  const ratio = guide.width / guide.height;
  return <FormDialog titleId={titleId} close={close}
    className={modal.panel + " flex w-fit max-w-[calc(100vw-1.5rem)] flex-col p-0"}>
    <FormDialogHeader title="稿图对位" titleId={titleId} close={close} closeLabel="关闭稿图对位"/>
    <div className={modal.body + " space-y-3 px-[var(--dialog-inset)] py-4"}>
      <div className="mx-auto grid min-w-0 place-items-center">
        <div className="relative isolate touch-none overflow-hidden bg-white" style={{
          aspectRatio: ratio,
          width: `min(calc(100vw - 1.5rem - 2 * var(--dialog-inset) - 2px), 40rem, ${56 * ratio}dvh)`
        }}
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
          <Image src={guide.url} alt={guide.label} fill unoptimized draggable={false} className={"pointer-events-none object-contain" + (image && guide.url.startsWith("blob:") ? " mix-blend-multiply" : "")}/>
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
  </FormDialog>;
}
