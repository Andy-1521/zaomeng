"use client";

import { useEffect, useId, useState } from "react";
import type { ReviewLayer } from "@/lib/dispatchReviewPsd";
import market from "@/app/market/Market.module.css";

type Layers = { layers: ReviewLayer[]; width: number; height: number };

function PreviewImage({ url, label }: { url: string; label: string }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  return <div className={`${market.checker} grid h-[min(42dvh,360px)] place-items-center rounded-md`}>
    {failed ? <div className="p-3 text-center text-xs text-white/70"><p>无法显示此预览，可下载完整 PSD 核对。</p>
      <button type="button" className="mt-2 underline" onClick={() => { setFailed(false); setAttempt(attempt + 1); }}>重试</button></div>
      : <img src={attempt ? url + "&attempt=" + attempt : url} alt={label} onError={() => setFailed(true)} className="h-full max-h-[min(42dvh,360px)] w-full object-contain" />}
  </div>;
}

function LayerInspector({ endpoint }: { endpoint: string }) {
  const [doc, setDoc] = useState<Layers | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const request = async () => {
      try {
        setError("");
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "PSD 图层暂时无法读取");
        if (!controller.signal.aborted) setDoc(data);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "PSD 图层暂时无法读取");
      }
    };
    void request();
    return () => controller.abort();
  }, [endpoint, attempt]);
  if (error) return <div role="alert" className="py-3 text-xs text-amber-100">{error}
    <button type="button" className="ml-2 underline" onClick={() => setAttempt(attempt + 1)}>重试</button></div>;
  if (!doc) return <p role="status" className="py-3 text-xs text-white/60">正在读取 PSD 图层…</p>;
  const composite = { id: 0, name: "整图预览", width: doc.width, height: doc.height, visible: true, canPreview: true, group: "" };
  const current = doc.layers.find(layer => layer.id === selected) ?? composite;
  const imageUrl = (id: number) => endpoint + "&layer=" + id;
  return <div className="mt-3 grid min-w-0 gap-3 md:grid-cols-[minmax(0,1.4fr)_minmax(175px,1fr)]">
    <figure className="min-w-0">
      <PreviewImage key={selected} url={imageUrl(selected)} label={current.name + "预览图"} />
      <figcaption className="mt-1.5 flex flex-wrap justify-between gap-x-2 text-xs text-white/65"><span>{current.name}</span>
        <span>{current.width} × {current.height} px</span></figcaption>
    </figure>
    <div className="min-w-0"><p className="mb-1.5 text-xs font-medium text-white/75">PSD 图层 · {doc.layers.length} 层</p>
      <div role="group" aria-label="选择 PSD 图层" className="grid max-h-[min(42dvh,360px)] content-start gap-1 overflow-y-auto">
        {[composite, ...doc.layers].map(layer => <button type="button" key={layer.id} className={market.layer} aria-pressed={selected === layer.id}
          disabled={!layer.canPreview} onClick={() => setSelected(layer.id)}>
          <span className={`${market.thumb} ${market.checker}`}>{layer.canPreview && <img src={imageUrl(layer.id)} loading="lazy" alt="" className="h-full w-full object-contain" />}</span>
          <span className="min-w-0"><strong>{layer.group && <span className="text-white/45">{layer.group} / </span>}{layer.name}</strong>
            <small>{layer.width} × {layer.height}{layer.visible ? "" : " · 隐藏层"}{layer.canPreview ? "" : " · 无独立像素"}</small></span>
        </button>)}
      </div>
    </div>
  </div>;
}

export default function DispatchReviewPsdPreview({ jobId, version, compact = false }: { jobId: string; version: number; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const endpoint = `/api/dispatch/reviews/psd-preview?jobId=${encodeURIComponent(jobId)}&version=${version}`;
  return <div className={compact ? "contents" : "my-3"}>
    <button type="button" className={compact ? undefined : market.button} onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={id}>
      {open ? "收起 PSD 图层" : compact ? "PSD 图层" : "查看 PSD 图层"}
    </button>
    {open && <div id={id} className="w-full min-w-0"><LayerInspector key={endpoint} endpoint={endpoint} /></div>}
  </div>;
}
