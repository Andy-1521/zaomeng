"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ZoomIn, ZoomOut } from "lucide-react";
import Button from "./ui/Button";
import FileAction from "./ui/FileAction";
import FormDialog, { FormDialogHeader } from "./FormDialog";
import modal from "./FormDialog.module.css";
import { deliveryThumbnail } from "./DispatchEffectThumbnail";

// Same backings as artwork.py's compare(). The internal sheet also contains private revision notes.
const backings = [
  { name: "品红底", color: "#ed007d", field: "pink" },
  { name: "翠绿底", color: "#00be88", field: "green" },
  { name: "亮蓝底", color: "#2443df", field: "blue" },
];

type ComparisonProps = { source: string; sourcePreview?: string | null; effect: string; version: number; hollow: boolean };

function previewAlpha(image: HTMLImageElement): "opaque" | "transparent" | "unknown" {
  const canvas = document.createElement("canvas");
  canvas.width = Math.min(image.naturalWidth, 960);
  canvas.height = Math.min(image.naturalHeight, 960);
  const context = canvas.getContext("2d");
  if (!context) return "unknown";
  try {
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return "transparent";
    return "opaque";
  } catch {
    // After receipt the signed OSS redirect may be displayable but not readable by canvas.
    return "unknown";
  }
}

function ComparisonDialog({ source, sourcePreview, effect, version, hollow, close }: ComparisonProps & { close: () => void }) {
  const [zoom, setZoom] = useState<{ name: string; width: number } | null>(null);
  const zoomArea = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const area = zoomArea.current;
    if (!area) return;
    area.scrollLeft = (area.scrollWidth - area.clientWidth) / 2;
    area.scrollTop = (area.scrollHeight - area.clientHeight) / 2;
  }, [zoom]);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState<Record<number, string>>({});
  const [alpha, setAlpha] = useState<ReturnType<typeof previewAlpha>>();
  const [legacy, setLegacy] = useState<string[] | null>();
  const [expiredPreview, setExpiredPreview] = useState<string | null>(null);
  const preview = deliveryThumbnail(effect);
  const needsSheet = hollow && (alpha === "opaque" || alpha === "unknown") &&
    /^\/api\/dispatch\/orders\/[^/]+\/approved-effect\?/.test(preview);
  // Some older effects include the substrate. Only the three approved panels may be shown to the buyer.
  useEffect(() => {
    if (!needsSheet || failed) return;
    const controller = new AbortController();
    const urls: string[] = [];
    async function load() {
      const response = await fetch(preview + "&backings=1", { signal: controller.signal, redirect: "error", cache: "no-store" });
      if (controller.signal.aborted) return;
      if (response.status === 204) return setLegacy(null);
      if (response.status !== 200) throw new Error("彩底图加载失败");
      const data = await response.formData();
      if (controller.signal.aborted) return;
      for (const { field } of backings) {
        const file = data.get(field);
        if (!(file instanceof Blob) || !file.size || file.type !== "image/webp") throw new Error("彩底图不完整");
        urls.push(URL.createObjectURL(file));
      }
      setLegacy(urls);
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [needsSheet, preview, failed]);
  const waiting = hollow && (!alpha || (needsSheet && legacy === undefined));
  const opaque = !waiting && alpha === "opaque" && !legacy;
  const showBackings = hollow && !opaque;
  const useSourcePreview = sourcePreview && sourcePreview !== expiredPreview;
  const panels = [
    { name: "需求原图", color: "#fff", url: useSourcePreview ? sourcePreview : source },
    ...(showBackings ? backings : [{ name: "交付效果图", color: "#fff" }]).map((row, i) => ({ ...row, url: legacy?.[i] ?? preview })),
  ];
  const delivery = version === 0 ? "首次交付" : `第 ${version} 次返稿`;
  const title = `${hollow ? "镂空" : "效果"}对比图 · ${delivery}`;
  const grid = zoom ? "grid-cols-1 grid-rows-1" : showBackings ? "grid-cols-2 grid-rows-2 md:grid-cols-4 md:grid-rows-1" : "grid-cols-2";
  return <FormDialog titleId="delivery-comparison-title" close={close}
    className={`${modal.panel} ${modal.reviewPanel} w-[min(1240px,calc(100%-1.5rem))] max-w-none p-0`}>
    <FormDialogHeader title={title} titleId="delivery-comparison-title" close={close} closeLabel="关闭对比图" />
    {opaque && <p role="status" className="px-4 pt-3 text-center text-sm text-amber-200">本版效果图未检测到透明区域</p>}
    {failed ? <div role="alert" className="flex flex-wrap items-center justify-center gap-3 py-12 text-sm">
      对比图暂时无法加载
      <Button type="button" variant="secondary" onClick={() => {
        setLoaded({}); setZoom(null); setAlpha(undefined); setLegacy(undefined); setAttempt(attempt + 1); setFailed(false);
      }}>重新加载</Button>
    </div> : <div className={`grid ${grid} h-[min(76dvh,760px)] min-h-0 gap-3 p-3 sm:p-5`}>
      {panels.map(({ name, color, url }, index) => {
        const ready = loaded[index] === url && (!waiting || index === 0);
        const action = (zoom ? "缩小" : "放大") + name;
        const enlarged = zoom?.name === name;
        return <Button type="button" key={index} hidden={!!zoom && !enlarged} disabled={!ready}
          aria-label={action} title={action} onClick={event => {
            if (zoom) return setZoom(null);
            const image = event.currentTarget.querySelector('img');
            if (image) setZoom({ name, width: image.getBoundingClientRect().width * 2 });
          }}
          className={`min-h-0 min-w-0 flex-col gap-2 ${zoom ? 'enabled:cursor-zoom-out' : 'enabled:cursor-zoom-in'} ${!zoom || enlarged ? 'flex' : ''}`}>
          <span ref={enlarged ? zoomArea : null} className={`relative flex min-h-0 w-full flex-1 ${enlarged ? 'overflow-auto overscroll-contain' : 'items-center justify-center'}`}>
            {!ready && <span className="absolute text-xs text-white/70">加载中…</span>}
            <img src={attempt && url.startsWith('/api/dispatch/') ? `${url}${url.includes('?') ? '&' : '?'}retry=${attempt}` : url}
              className={enlarged ? 'm-auto h-auto max-w-none shrink-0' : 'max-h-full max-w-full'}
              style={{ width: enlarged ? zoom.width : undefined, backgroundColor: color, visibility: ready ? 'visible' : 'hidden' }}
              decoding="async" alt={name} onLoad={event => {
                if (hollow && index === 1 && !alpha) setAlpha(previewAlpha(event.currentTarget));
                setLoaded(items => ({ ...items, [index]: url }));
              }} onError={() => {
                if (useSourcePreview && url === sourcePreview) setExpiredPreview(sourcePreview);
                else setFailed(true);
              }} />
          </span>
          <span className="inline-flex w-full items-center justify-center gap-1.5 text-xs text-white/80">
            {name}{zoom ? <ZoomOut aria-hidden size={14} /> : <ZoomIn aria-hidden size={14} />}
          </span>
        </Button>;
      })}
    </div>}
  </FormDialog>;
}

export default function DispatchDeliveryComparison({iconOnly,...props}: ComparisonProps & {iconOnly?:boolean}) {
  const [open, setOpen] = useState(false);
  return <>
    <FileAction action={props.hollow ? "hollowComparison" : "effectComparison"} iconOnly={iconOnly} onClick={() => setOpen(true)} />
    {open && <ComparisonDialog key={props.effect} {...props} close={() => setOpen(false)} />}
  </>;
}
