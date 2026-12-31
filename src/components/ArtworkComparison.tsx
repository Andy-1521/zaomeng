'use client';

import { useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { reviewImageIdentity } from '@/lib/reviewImageIdentity';
import { Columns2, Image as ImageIcon, MoveHorizontal, Scan, ZoomIn, ZoomOut } from 'lucide-react';
import Button from './ui/Button';
import FileAction from './ui/FileAction';
import WorkspaceSelect from './WorkspaceSelect';
import styles from './ArtworkComparison.module.css';

export type CanvasPlacement = {className: string; style: CSSProperties};
type Picture = {
  label: string;
  tone?: 'current' | 'previous' | 'delivered';
  emptyLabel?: string;
  canvas?: { size?: Size; render: (placement:CanvasPlacement)=>ReactNode };
  url?: string | null;
  preview?: string | null;
  download?: { name: string; url: string } | null;
  effect?: boolean;
  hollow?: boolean;
};
type Props = {
  sources: Picture[];
  result: Picture;
  onView?: (image: { url: string; name: string; inspectTransparency?: boolean }) => void;
  onReady?: (ready: boolean) => void;
  renew?: (url:string) => Promise<string | undefined>;
  review?: {files:ReactNode; artist?:ReactNode; beforeActions?:ReactNode; actions?:ReactNode};
};

const colors = [['棋盘格', ''], ['白底', '#ffffff'], ['深色底', '#27282e'], ['品红底', '#ed007d'], ['翠绿底', '#00be88'], ['亮蓝底', '#2443df']];
const clamp = (value:number, min:number, max:number) => Math.max(min, Math.min(max, value));
type Size = {width:number; height:number};
type Point = {x:number; y:number};
const initial = {x:.5, y:.5, zoom:1};
const centered = {x:0, y:0};

// Keep the focal point in image coordinates: a camera photo and a flat draft rarely have the same aspect ratio.
function frame(size:Size, bounds:Size, view:typeof initial) {
  const fit = Math.min(1, bounds.width / size.width, bounds.height / size.height);
  const width = size.width * fit * view.zoom, height = size.height * fit * view.zoom;
  const start = (box:number, image:number, center:number) => image <= box ? (box-image)/2 : clamp(box/2-image*center,box-image,0);
  return {fit, width, height, left:start(bounds.width,width,view.x), top:start(bounds.height,height,view.y)};
}

// Keep the decoded full-size image while only its signature changes. Remount
// with the latest URL when selecting another file or retrying a failed read.
function ComparisonImage({src, ...props}:ComponentProps<'img'>) {
  const [initialSrc] = useState(src);
  return <img {...props} src={initialSrc}/>;
}

export default function ArtworkComparison({sources, result, onView, onReady, review, renew}:Props) {
  const [index,setIndex] = useState(0);
  const [selectedMode,setMode] = useState<'pair'|'wipe'|'single'|'source'>('pair');
  const [compact,setCompact] = useState(false);
  const [split,setSplit] = useState(50);
  const [color,setColor] = useState('');
  const [view,setView] = useState(initial);
  const [photoShift,setPhotoShift] = useState(centered);
  const [bounds,setBounds] = useState({width:0,height:0});
  const [dimensions,setDimensions] = useState<Record<string,Size|null>>({});
  const port = useRef<HTMLDivElement>(null);
  const points = useRef(new Map<number,Point>());
  const pair = [sources[index] ?? sources[0] ?? {label:'订单原照'}, result];
  const sizes = pair.map(p => p.canvas?.size ?? (p.url ? dimensions[reviewImageIdentity(p.url)] : null));
  const ready = !!sizes[0] && !!sizes[1];
  const isReview = !!review;
  const mobile = isReview && compact;
  const mode = mobile && selectedMode==='source' ? 'pair' : selectedMode;
  const solo = mode==='source' || mode==='single';
  // A clipped pane can hide the retry button when switching to a missing reference.
  const wipe = mode === 'wipe' && ready;
  const hasArtwork = pair.some((image,i)=>image.effect && (image.canvas || image.url) && (i ? mode!=='source' : mode!=='single'));
  // Product photos include margins. Align the reference once, then pan both from the draft.
  const alignPhoto = !!review && mode==='pair' && !pair[0].effect && !pair[0].canvas && !result.canvas;
  const frames = sizes.map((size,i) => size && bounds.width ? frame(size,bounds,
    alignPhoto && !i ? {...view,x:view.x+photoShift.x,y:view.y+photoShift.y} : view) : null);
  const gutter = solo ? frames[Number(mode==='single')]?.top : Math.min(frames[0]?.top ?? 0,frames[1]?.top ?? 0);
  const fit = (mode==='source' ? frames[0]?.fit : frames[1]?.fit) || frames[0]?.fit || 1;
  const pixelZoom = 1/fit;
  const maxZoom = Math.max(12, pixelZoom);
  const scale = Math.round(view.zoom*fit*100);
  useLayoutEffect(() => onReady?.(ready), [onReady, ready]);
  useLayoutEffect(() => {
    const pane = port.current!;
    const workspace = pane.closest('section')!;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) if (entry.target===pane) setBounds(entry.contentRect);
      setCompact(workspace.clientWidth <= 610);
    });
    observer.observe(pane);
    if (isReview) observer.observe(workspace);
    return () => observer.disconnect();
  }, [isReview]);

  function zoom(next:number, side=1, at?:Point) {
    const target = clamp(next,1,maxZoom);
    if (target === 1) {
      setPhotoShift(centered);
      return setView(initial);
    }
    const pane = frames[side];
    if (!at || !pane) return setView({...view,zoom:target});
    const focus = (pos:number, start:number, len:number, box:number) =>
      clamp((pos-start)/len + (box/2-pos)*view.zoom/(target*len),0,1);
    const shift = alignPhoto && side===0 ? photoShift : centered;
    setView({zoom:target, x:clamp(focus(at.x,pane.left,pane.width,bounds.width)-shift.x,0,1),
      y:clamp(focus(at.y,pane.top,pane.height,bounds.height)-shift.y,0,1)});
  }
  function local(event:MouseEvent<HTMLElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    return {x:event.clientX-box.left,y:event.clientY-box.top};
  }
  function pan(e:PointerEvent<HTMLElement>, side:number) {
    const pointers = points.current, prev = pointers.get(e.pointerId), pane = frames[side];
    if (!prev || !pane) return;
    const point = local(e);
    pointers.set(e.pointerId,point);
    if (pointers.size === 2) {
      const other = [...pointers.entries()].find(([id]) => id !== e.pointerId)![1];
      const distance = (p:Point) => Math.max(1,Math.hypot(other.x-p.x,other.y-p.y));
      zoom(view.zoom*distance(point)/distance(prev),side,{x:(point.x+other.x)/2,y:(point.y+other.y)/2});
    } else if (view.zoom > 1) {
      const center = (len:number, box:number, start:number, delta:number, focus:number) =>
        len <= box ? focus : clamp((box/2-start-delta)/len,box/(2*len),1-box/(2*len));
      const x = center(pane.width,bounds.width,pane.left,point.x-prev.x,view.x);
      const y = center(pane.height,bounds.height,pane.top,point.y-prev.y,view.y);
      if (alignPhoto && side===0) {
        setPhotoShift({x:pane.width>bounds.width ? x-view.x : photoShift.x,
          y:pane.height>bounds.height ? y-view.y : photoShift.y});
      } else {
        const photo = frames[0];
        if (alignPhoto && photo) {
          // Equal fractions drift on a square photo paired with a tall print. Match screen pixels instead.
          setPhotoShift({x:photoShift.x+(x-view.x)*(pane.width/photo.width-1),
            y:photoShift.y+(y-view.y)*(pane.height/photo.height-1)});
        }
        setView({...view,x,y});
      }
    }
  }
  function reset() {
    setSplit(50); setView(initial); setPhotoShift(centered); points.current.clear();
  }
  function register(url:string, size:Size|null) {
    setDimensions(current=>({...current,[reviewImageIdentity(url)]:size}));
  }
  async function retry(url:string) {
    if (renew && !await renew(url)) return;
    setDimensions(current=>{
      const next={...current}; delete next[reviewImageIdentity(url)]; return next;
    });
  }
  const sourcePicker = sources.length > 1 && <WorkspaceSelect label="对照来源" value={String(index)} onChange={value=>{setIndex(Number(value));reset();}}
    options={sources.map(({label},i)=>({label,value:String(i)}))}/>;
  const modes = <div className={styles.switch} role="group" aria-label="看图方式">
    {review && !mobile && <Button variant="segment" type="button" disabled={!pair[0].url && !pair[0].canvas} aria-pressed={mode==='source'} onClick={()=>{setMode('source');reset();}}><ImageIcon size={15}/>{pair[0].effect ? '对照稿' : '原图'}</Button>}
    {review && !mobile && <Button variant="segment" type="button" disabled={!result.url && !result.canvas} aria-pressed={mode==='single'} onClick={()=>{setMode('single');reset();}}><ImageIcon size={15}/>成稿</Button>}
    <Button variant="segment" type="button" aria-pressed={!wipe && !solo} onClick={()=>{setMode('pair');reset();}}><Columns2 size={15}/>并排</Button>
    <Button variant="segment" type="button" disabled={!ready} aria-pressed={wipe} onClick={()=>{setMode('wipe');reset();}}><MoveHorizontal size={15}/>滑动</Button>
    {mobile && <Button variant="segment" type="button" disabled={!sizes[1]} aria-pressed={mode==='single'} onClick={()=>{setMode('single');reset();}}><ImageIcon size={15}/>单图</Button>}
  </div>;
  const controls = <div className={styles.controls}>
      {!review && sourcePicker}
      {!review && modes}
      <div className={styles.zoom} role="group" aria-label="同步缩放">
        <Button type="button" disabled={view.zoom===1} aria-label="同步缩小" title="同步缩小" onClick={()=>zoom(view.zoom/1.4)}><ZoomOut size={17}/></Button>
        <Button type="button" aria-label="适应画面" title="适应画面" onClick={reset}>{view.zoom===1 ? <Scan size={16}/> : `${scale}%`}</Button>
        <Button type="button" disabled={!frames.some(Boolean) || view.zoom>=maxZoom} aria-label="同步放大" title="同步放大" onClick={()=>zoom(view.zoom*1.4)}><ZoomIn size={17}/></Button>
        <Button type="button" disabled={!frames[mode==='source'?0:1]} aria-label={mode==='source'?'原图原始像素':'成稿原始像素'} title="原始像素" aria-pressed={view.zoom===pixelZoom} onClick={()=>zoom(pixelZoom)}>1:1</Button>
      </div>
      {hasArtwork && <div className={styles.colors} role="group" aria-label="检查底色">
        {colors.map(([label,value])=><Button key={label} type="button" aria-label={label} title={label} aria-pressed={color===value} onClick={()=>setColor(value)}>
          <span className={value ? undefined : styles.grid} style={{backgroundColor:value || undefined}}/>
        </Button>)}
      </div>}
    </div>;
  return <section className={`${styles.compare} ${review ? styles.workspace : ''}`} aria-label={result.canvas ? 'PSD 画面对比' : '原图与成稿对比'}>
    {review ? <div className={styles.modeBar}>{modes}{review.files}</div> : controls}
    <div className={styles.stage} data-wipe={wipe} data-single={solo} data-source={mode==='source'}
      style={review ? { '--image-gutter': `${Math.max(0,Math.floor(gutter ?? 0))}px` } as CSSProperties : undefined}>
      {pair.map((image,i)=>{
        const alt = result.canvas ? image.label : i===1 ? '独立效果图' : image.effect ? image.label : '订单原照';
        const panel = frames[i], size = sizes[i], url = image.url;
        const placement = panel ? { width:panel.width, height:panel.height, backgroundColor:image.effect ? color : undefined,
          transform:`translate3d(${Math.round(panel.left)}px,${Math.round(panel.top)}px,0)` } : { visibility:'hidden' as const };
        return <figure key={i}>
          <figcaption data-tone={image.tone}>
            {review && !i && sourcePicker ? sourcePicker : <span>{image.label}</span>}
            {i===1 && review?.artist && <small className={styles.artist}>{review.artist}</small>}
            {size && <small>{size.width} × {size.height}</small>}
          </figcaption>
          <div ref={i===0 ? port : undefined} className={styles.port} data-enlarged={panel ? view.zoom>1 && (panel.width>bounds.width || panel.height>bounds.height) : undefined}
            title={alignPhoto && panel && view.zoom>1 ? (i ? '同步移动原照与成稿' : '单独移动原照') : undefined}
            style={{clipPath:wipe && i===1 ? `inset(0 0 0 ${split}%)` : undefined,
              backgroundColor:image.effect && panel && color ? `color-mix(in srgb, ${color} 16%, #101012)` : undefined}}
            onPointerDown={e=>{
              if (e.button!==0 || !panel || points.current.size>=2 || (e.target as Element).closest('button')) return;
              e.currentTarget.setPointerCapture(e.pointerId); points.current.set(e.pointerId,local(e));
            }} onPointerMove={e=>pan(e,i)} onLostPointerCapture={e=>points.current.delete(e.pointerId)}>
            {image.canvas ? image.canvas.render({className:`${styles.canvas} ${color ? '' : styles.grid}`,style:placement})
              : !url ? <span>{image.emptyLabel ?? (i ? '尚无效果图' : '暂无原照')}</span> : size===null ? <Button type="button" onClick={()=>void retry(url)}>加载失败，点击重试</Button> : <>
              {!size && <span className={styles.loading} style={image.preview ? {backgroundImage:`url(${JSON.stringify(image.preview)})`} : undefined}>正在加载原图…</span>}
              <ComparisonImage key={reviewImageIdentity(url)} alt={alt} src={url} draggable={false} decoding="async" fetchPriority="high" className={image.effect && !color ? styles.grid : undefined}
                onLoad={e=>register(url,{width:e.currentTarget.naturalWidth,height:e.currentTarget.naturalHeight})}
                onError={()=>register(url,null)} style={placement}/>
            </>}
          </div>
          {url && onView && <div className={styles.links} role="group" aria-label={alt+'操作'}>
            <FileAction iconOnly action="view" onClick={()=>onView({url,name:image.tone ? image.label : alt,inspectTransparency:image.hollow})}/>
            {image.download && <FileAction iconOnly action={image.effect ? 'effect' : 'original'} download={image.download.name} href={image.download.url}/>}
          </div>}
        </figure>;
      })}
      {wipe && <div className={styles.divider} style={{left:`${split}%`}}>
        <div role="slider" tabIndex={0} aria-label="对比分界线" aria-valuemin={5} aria-valuemax={95} aria-valuenow={split}
          onKeyDown={e=>{
            const change:Record<string,number> = {ArrowLeft:-5,ArrowRight:5,Home:-100,End:100};
            if (!change[e.key]) return;
            e.preventDefault(); setSplit(clamp(split+change[e.key],5,95));
          }} onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)} onPointerMove={e=>{
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const box=port.current!.getBoundingClientRect();
            setSplit(clamp(Math.round((e.clientX-box.left)*100/box.width),5,95));
          }}><MoveHorizontal size={18}/></div>
      </div>}
    </div>
    {review && <>
      {review.beforeActions}
      <div className={styles.footer}>{controls}{review.actions}</div>
    </>}
  </section>;
}
