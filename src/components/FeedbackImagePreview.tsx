"use client";

import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import styles from "./FeedbackImagePreview.module.css";

import market from "@/app/market/Market.module.css";

type PreviewImage = { name: string; url: string; inspectTransparency?: boolean };
const backdrops = [
  { label: '棋盘格', color: '' }, { label: '白底', color: '#ffffff' },
  { label: '蓝底', color: '#2477dc' }, { label: '深色底', color: '#181824' },
];

export default function FeedbackImagePreview({ image, close, zoomable = false }: { image: PreviewImage; close: () => void; zoomable?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);
  const [background, setBackground] = useState('');
  const fit = natural.width && bounds.width ? Math.min(bounds.width / natural.width, bounds.height / natural.height) : 0;
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const observer = new ResizeObserver(([entry]) => setBounds(entry.contentRect));
    if (viewport.current) observer.observe(viewport.current);
    return () => { observer.disconnect(); element.close(); };
  }, []);
  const zoomBy = (step: number) => setZoom(current => Math.max(1, Math.min(4, current + step)));
  return (
    <dialog ref={dialog} className={styles.preview} aria-label={zoomable ? image.name + "预览" : `截图预览：${image.name}`}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); close(); }}
      onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className={styles.previewBody}>
        <div className={styles.previewHeader}>
          <strong>{image.name}</strong>
          {zoomable && image.inspectTransparency && <div className={styles.swatches} role="group" aria-label="预览底色">
            {backdrops.map(({label, color}) => <Button type="button" key={label} aria-label={label} title={label}
              aria-pressed={background === color} onClick={() => setBackground(color)}>
              <span className={color ? undefined : market.checker} style={{backgroundColor: color || undefined}} />
            </Button>)}
          </div>}
          {zoomable ? <>
            <Button type="button" aria-label="缩小" disabled={zoom === 1} onClick={() => zoomBy(-0.5)}>−</Button>
            <Button type="button" aria-label="适应窗口" title="适应窗口" onClick={() => setZoom(1)}>{zoom * 100}%</Button>
            <Button type="button" aria-label="放大" disabled={zoom === 4} onClick={() => zoomBy(0.5)}>＋</Button>
          </> : <a href={image.url} target="_blank" rel="noreferrer">打开原图</a>}
          <CloseButton type="button" onClick={close} aria-label="关闭截图预览" />
        </div>
        {zoomable ? <div ref={viewport} className={styles.zoomViewport} tabIndex={0} aria-label="图片预览区域">
          <img src={image.url} alt={image.name} onLoad={event => setNatural({width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight})}
            onDoubleClick={() => setZoom(zoom === 1 ? 2 : 1)} className={styles.zoomImage + " " + market.checker}
            style={{ background: background || undefined, ...(fit ? { width: natural.width * fit * zoom, height: natural.height * fit * zoom } : {}) }} />
        </div> : <Image className={market.checker} src={image.url} alt={image.name} width={1280} height={960} loading="eager" unoptimized />}
      </div>
    </dialog>
  );
}
