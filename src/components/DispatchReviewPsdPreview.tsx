"use client";

import FileAction from "@/components/ui/FileAction";
import Button from "@/components/ui/Button";
import { useEffect, useId, useState, type ReactNode } from "react";
import type { ReviewLayer } from "@/lib/dispatchReviewPsd";
import market from "@/app/market/Market.module.css";

import styles from "./DispatchReviewPsdPreview.module.css";

type Layers = { layers: ReviewLayer[]; width: number; height: number };

function PreviewImage({ url, layer, doc }: { url: string; layer: ReviewLayer; doc: Layers }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const ratio = doc.width / doc.height;
  return <div className={styles.stage}>
    {failed ? <div className="p-3 text-center text-xs text-white/70"><p>此图层预览暂时无法显示。</p>
      <Button type="button" className="mt-2 underline" onClick={() => { setFailed(false); setAttempt(attempt + 1); }}>重试</Button></div>
      : <div className={styles.canvas + " " + market.checker} style={{width: `min(100cqw, ${ratio * 100}cqh)`, aspectRatio: ratio}}>
        <img src={attempt ? url + "&attempt=" + attempt : url} alt={layer.name + "预览图"} onError={() => setFailed(true)}
          style={{left: layer.left / doc.width * 100 + "%", top: layer.top / doc.height * 100 + "%",
            width: layer.width / doc.width * 100 + "%", height: layer.height / doc.height * 100 + "%"}} />
      </div>}
  </div>;
}

export function PsdLayerInspector({ endpoint, renderLayout }: {
  endpoint: string;
  renderLayout?: (selectedPreview: ReactNode, layerList: ReactNode) => ReactNode;
}) {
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
  if (!doc) {
    const status = error ? <div role="alert" className="py-3 text-xs text-amber-100">{error}
    <Button type="button" className="ml-2 underline" onClick={() => setAttempt(attempt + 1)}>重试</Button></div> : <p role="status" className="py-3 text-xs text-white/60">正在读取 PSD 图层…</p>;
    return renderLayout ? renderLayout(null, status) : status;
  }
  const composite: ReviewLayer = { id: 0, left: 0, top: 0, isGroup: false, parentId: null, name: "整图预览", width: doc.width, height: doc.height, visible: true, canPreview: true };
  const current = doc.layers.find(layer => layer.id === selected) ?? composite;
  const imageUrl = (id: number) => endpoint + (endpoint.includes("?") ? "&" : "?") + "layer=" + id;
  const children = new Map<number | null, ReviewLayer[]>();
  for (const layer of doc.layers) {
    const parentId = layer.parentId ?? null;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId)!.push(layer);
  }
  function row(layer: ReviewLayer): ReactNode {
    if (layer.isGroup) return <details key={layer.id} open={layer.visible}>
      <summary className={styles.group}>{layer.name || "未命名组"} <span className="text-white/45">· 组{layer.visible ? "" : " · 隐藏"}</span></summary>
      <div className={styles.children}>{children.get(layer.id)?.map(row)}</div>
    </details>;
    return <Button type="button" key={layer.id} className={market.layer} aria-pressed={selected === layer.id}
      disabled={!layer.canPreview} onClick={() => setSelected(layer.id)}>
      <span className={`${market.thumb} ${market.checker}`}>{layer.canPreview && <img src={imageUrl(layer.id)} loading="lazy" alt="" className="h-full w-full object-contain" />}</span>
      <span className="min-w-0"><strong>{layer.name || "未命名图层"}</strong>
        <small>{layer.width} × {layer.height}{layer.visible ? "" : " · 隐藏层"}{layer.canPreview ? "" : layer.width && layer.height ? " · 无独立预览" : " · 无独立像素"}</small></span>
    </Button>;
  }
  const groupCount = doc.layers.filter(layer => layer.isGroup).length;
  const preview = <figure className="min-w-0">
      <PreviewImage key={selected} url={imageUrl(selected)} layer={current} doc={doc} />
      <figcaption className="mt-1.5 flex flex-wrap justify-between gap-x-2 text-xs text-white/65"><span>{current.name}</span>
        <span>{selected !== 0 && `X ${current.left} · Y ${current.top} · `}{current.width} × {current.height} px</span></figcaption>
    </figure>;
  const list = <div className="min-w-0"><p className="mb-1.5 text-xs font-medium text-white/75">PSD 图层 · {doc.layers.length - groupCount} 层 · {groupCount} 组</p>
      <div role="group" aria-label="选择 PSD 图层" className="grid max-h-[min(42dvh,360px)] content-start gap-1 overflow-y-auto">
        {row(composite)}{children.get(null)?.map(row)}
      </div>
    </div>;
  return renderLayout ? renderLayout(selected === 0 ? null : preview, list) :
    <div className="mt-3 grid min-w-0 gap-3 md:grid-cols-[minmax(0,1.4fr)_minmax(175px,1fr)]">{preview}{list}</div>;
}

export default function DispatchReviewPsdPreview({ jobId, version, compact }: { jobId: string; version: number; compact?: boolean }) {
  return <DispatchPsdPreview endpoint={`/api/dispatch/reviews/psd-preview?jobId=${encodeURIComponent(jobId)}&version=${version}`} compact={compact} />;
}

export function DispatchPsdPreview({ endpoint, compact = false, children }: { endpoint: string; compact?: boolean; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className={compact ? "contents" : "my-3 flex flex-wrap items-center gap-x-4"}>
    <FileAction action="layers" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={id} />
    {children}
    <div id={id} hidden={!open} className="w-full min-w-0">{open && <PsdLayerInspector key={endpoint} endpoint={endpoint} />}</div>
  </div>;
}
