"use client";

import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import { ZoomIn, ZoomOut } from 'lucide-react';
import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import styles from "./FeedbackImagePreview.module.css";

import market from "@/app/market/Market.module.css";

type PreviewImage = { name: string; url: string; inspectTransparency?: boolean };
const backdrops = [
  { label: '棋盘格', color: '' }, { label: '白底', color: '#ffffff' },
  { label: '蓝底', color: '#2477dc' }, { label: '深色底', color: '#181824' },
];

export default function FeedbackImagePreview({ image, close, zoomable = false, closeLabel = '关闭截图预览', renew }: {
  image: PreviewImage; close: () => void; zoomable?: boolean; closeLabel?: string;
  renew?: (url:string) => Promise<string | undefined>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState({ url: '', width: 0, height: 0 });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [renewed,setRenewed] = useState<{original:string; url:string}>();
  const [retrying,setRetrying] = useState(false);
  const [unavailable,setUnavailable] = useState(false);
  const url = renewed?.original === image.url ? renewed.url : image.url;
  const failed = failedUrl === url;
  const loaded = !failed && natural.url === url;
  async function retry() {
    if (renew) {
      setRetrying(true);
      try {
        const next = await renew(url);
        setUnavailable(!next);
        if (!next) return;
        setRenewed({original:image.url,url:next});
      } finally { setRetrying(false); }
    }
    setFailedUrl(null);
  }
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);
  const [background, setBackground] = useState('');
  const fit = loaded && natural.width && bounds.width ? Math.min(bounds.width / natural.width, bounds.height / natural.height) : 0;
  useEffect(() => {
    const element = dialog.current!;
    const trigger = document.activeElement;
    element.showModal();
    const observer = new ResizeObserver(([entry]) => setBounds(entry.contentRect));
    if (viewport.current) observer.observe(viewport.current);
    return () => {
      observer.disconnect();
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({preventScroll:true});
    };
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
            <Button type="button" aria-label="缩小" title="缩小" disabled={!loaded || zoom === 1} onClick={() => zoomBy(-0.5)}><ZoomOut size={17} aria-hidden="true"/></Button>
            <Button type="button" aria-label="适应窗口" title="适应窗口" disabled={!loaded} onClick={() => setZoom(1)}>{zoom * 100}%</Button>
            <Button type="button" aria-label="放大" title="放大" disabled={!loaded || zoom === 4} onClick={() => zoomBy(0.5)}><ZoomIn size={17} aria-hidden="true"/></Button>
          </> : <a href={image.url} target="_blank" rel="noreferrer">打开原图</a>}
          <CloseButton type="button" onClick={close} aria-label={closeLabel} />
        </div>
        {zoomable ? <div ref={viewport} className={styles.zoomViewport} tabIndex={0} aria-label="图片预览区域">
          {failed ? <div className={styles.message} role="alert">
            {unavailable ? '暂时无法更新图片，请返回审稿核对稿件状态。' : '图片加载失败'}
            {unavailable && <Button type="button" variant="secondary" onClick={close}>返回审稿</Button>}
            <Button type="button" variant="secondary" disabled={retrying} onClick={retry}>{retrying ? '重新加载中…' : '重新加载'}</Button>
          </div> : <>
            {!loaded && <div className={styles.message} role="status">图片加载中…</div>}
            <img key={url} src={url} alt={image.name} onError={()=>setFailedUrl(url)}
              onLoad={event => setNatural({url, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight})}
              onDoubleClick={() => setZoom(zoom === 1 ? 2 : 1)} className={styles.zoomImage + " " + market.checker}
              style={{ background: background || undefined, ...(fit ? { width: natural.width * fit * zoom, height: natural.height * fit * zoom } : {display:'none'}) }} />
          </>}
        </div> : <Image className={market.checker} src={image.url} alt={image.name} width={1280} height={960} loading="eager" unoptimized />}
      </div>
    </dialog>
  );
}
