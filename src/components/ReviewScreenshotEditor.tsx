'use client';

import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import { useEffect, useRef, useState, type PointerEvent } from 'react';

type Point = { x: number; y: number };

export default function ReviewScreenshotEditor({ url, onSave, onClose }: {
  url: string; onSave: (image: Blob) => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const background = useRef<HTMLImageElement | null>(null);
  const paths = useRef<Point[][]>([]);
  const active = useRef<number | null>(null);
  const [count, setCount] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  function repaint() {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx || !background.current) return;
    ctx.clearRect(0, 0, el.width, el.height);
    ctx.drawImage(background.current, 0, 0, el.width, el.height);
    ctx.strokeStyle = '#ff3153';
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = Math.max(3, Math.max(el.width, el.height) / 190);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const [first, ...rest] of paths.current) {
      ctx.beginPath();
      if (!rest.length) {
        ctx.arc(first.x, first.y, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.moveTo(first.x, first.y);
        for (const p of rest) ctx.lineTo(p.x, p.y);
        ctx.stroke();
      }
    }
  }
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const img = new Image();
    img.onload = () => {
      const surface = canvas.current;
      if (!surface) return;
      const scale = Math.min(1, 2048 / Math.max(img.width, img.height));
      surface.width = Math.max(1, Math.round(img.width * scale));
      surface.height = Math.max(1, Math.round(img.height * scale));
      background.current = img;
      repaint();
    };
    img.onerror = () => setError('这张图片无法打开，请重新选择');
    img.src = url;
    return () => { img.onload = null; img.onerror = null; el.close(); };
  }, [url]);
  function point(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - rect.left) * event.currentTarget.width / rect.width, y: (event.clientY - rect.top) * event.currentTarget.height / rect.height };
  }
  return <dialog ref={dialog} aria-label="标注截图" onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose(); }}
    className="fixed inset-0 m-auto max-h-[92dvh] max-w-[94vw] rounded-xl border border-white/15 bg-[#141320] p-4 text-white backdrop:bg-black/75">
    <header className="mb-3 flex items-center justify-between gap-6"><strong>标注截图</strong><CloseButton type="button" onClick={onClose} aria-label="关闭截图标注" /></header>
    <canvas ref={canvas} className="mx-auto block h-auto max-h-[65dvh] w-auto max-w-full touch-none cursor-crosshair"
      onPointerDown={e => {
        if (!background.current || active.current !== null || e.button !== 0 || saving) return;
        active.current = e.pointerId;
        e.currentTarget.setPointerCapture(e.pointerId);
        paths.current.push([point(e)]); setCount(paths.current.length); repaint();
      }}
      onPointerMove={e => { if (active.current === e.pointerId) { paths.current.at(-1)!.push(point(e)); repaint(); } }}
      onLostPointerCapture={() => { active.current = null; }} />
    {error && <p role="alert" className="text-xs text-rose-200">{error}</p>}
    <footer className="mt-3 flex items-center justify-between gap-3 text-sm">
      <Button type="button" disabled={!count || saving} className="disabled:opacity-40" onClick={() => { paths.current.pop(); setCount(paths.current.length); repaint(); }}>撤销一笔</Button>
      <Button variant="primary" type="button" disabled={!count || saving} className="rounded-full px-4 py-2 disabled:opacity-40" onClick={() => {
        setSaving(true);
        canvas.current!.toBlob(blob => {
          if (blob) onSave(blob);
          else { setSaving(false); setError('保存标注失败，请重试'); }
        }, 'image/webp', .94);
      }}>使用标注图</Button>
    </footer>
  </dialog>;
}
