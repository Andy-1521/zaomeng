"use client";

import { useEffect, useState, type ComponentProps } from 'react';
import { ZoomIn } from 'lucide-react';
import { useUser, type WorkspaceIdentity } from '@/contexts/UserContext';
import { maxBatchSize } from '@/lib/dispatchBatch';
import { fetchWorkspaceList, galleryFirstPageSize as pageSize } from '@/lib/workspaceNavigation';
import DispatchBatchDialog, { batchKey } from './DispatchBatchDialog';
import DispatchThumbnail from './DispatchThumbnail';
import FeedbackImagePreview from './FeedbackImagePreview';
import FormDialog, { FormDialogHeader } from './FormDialog';
import modal from './FormDialog.module.css';
import Button from './ui/Button';
import Pagination from './ui/Pagination';

type Photo = ComponentProps<typeof DispatchBatchDialog>['photos'][number];
type Gallery = { data: Photo[]; pagination: { total: number; hasMore: boolean } };
type PickerProps = { close: () => void; retries: ComponentProps<typeof DispatchBatchDialog>['retries'] };

export default function DispatchGalleryPicker(props: PickerProps) {
  const { workspaceIdentity } = useUser();
  return workspaceIdentity && <Picker key={workspaceIdentity.id} user={workspaceIdentity} {...props} />;
}

function Picker({ user, close, retries }: PickerProps & { user: WorkspaceIdentity }) {
  const [request, setRequest] = useState({ favorite: false, page: 1 });
  const { favorite, page } = request;
  const [gallery, setGallery] = useState<Gallery | null>();
  const [saved,setSaved] = retries;
  const key = batchKey(user.id);
  const selected = saved.get(key)?.photos ?? [];
  function setSelected(photos:Photo[]) {
    setSaved(previous => {
      const updated = new Map(previous);
      if (photos.length) updated.set(key,{photos});
      else {
        updated.delete(key);
        const draftKey = batchKey(user.id,selected);
        if (!updated.get(draftKey)?.pending) updated.delete(draftKey);
      }
      return updated;
    });
  }
  const [zoom, setZoom] = useState<Photo>();
  const [batch, setBatch] = useState<Photo[]>();

  function load(page: number, favorite: boolean) {
    setGallery(undefined);
    setRequest({ page, favorite });
  }

  useEffect(() => {
    const controller = new AbortController();
    const { page, favorite } = request;
    const url = `/api/plugin/captured-images?limit=${pageSize}&offset=${(page - 1) * pageSize}&scope=${favorite ? 'favorite' : 'all'}&date=all&timezoneOffset=${new Date().getTimezoneOffset()}`;
    void fetchWorkspaceList(url, user, controller.signal).then(async response => {
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok || !result.success) return setGallery(null);
      const pages = Math.max(1, Math.ceil(result.pagination.total / pageSize));
      if (page > pages) load(pages, favorite);
      else setGallery(result);
    }).catch(() => { if (!controller.signal.aborted) setGallery(null); });
    return () => controller.abort();
  }, [user, request]);

  if (batch) return <DispatchBatchDialog photos={batch} retries={retries} onClose={done => done ? close() : setBatch(undefined)} />;

  const photos = gallery?.data ?? [];
  const ids = selected.map(photo => photo.id);
  const available = photos.filter(photo => !ids.includes(photo.id));
  const full = selected.length >= maxBatchSize;
  return <FormDialog titleId="gallery-batch-title" close={close} className={`${modal.panel} ${modal.publish} flex w-[min(94vw,46rem)] flex-col text-sm`}>
    <FormDialogHeader title="图库批量下单" titleId="gallery-batch-title" close={close} closeLabel="关闭图库选图" />
    <div className="flex items-center gap-2 px-[var(--dialog-inset)] py-3">
      <Button type="button" variant="secondary" aria-pressed={!favorite} onClick={() => favorite && load(1, false)}>全部</Button>
      <Button type="button" variant="secondary" aria-pressed={favorite} onClick={() => !favorite && load(1, true)}>收藏</Button>
      {!!photos.length && <Button type="button" className="ml-auto min-h-9 text-xs text-[var(--zm-action)]"
        disabled={selected.length + available.length > maxBatchSize}
        onClick={() => setSelected(available.length ? [...selected, ...available] : selected.filter(item => !photos.some(photo => photo.id === item.id)))}>
        {available.length ? '全选本页' : '取消本页全选'}
      </Button>}
    </div>
    <div key={`${favorite}-${page}`} className={`${modal.body} px-[var(--dialog-inset)] pb-3`}>
      {photos.length ? <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 sm:gap-3">
        {photos.map((photo, index) => {
          const position = ids.indexOf(photo.id) + 1;
          const label = `原图 ${(page - 1) * pageSize + index + 1}`;
          return <div key={photo.id} className="relative aspect-square min-w-0">
            <Button type="button" aria-pressed={!!position} aria-label={`选择${label}`} disabled={full && !position}
              className="relative size-full overflow-hidden rounded-lg border border-white/15 bg-black/25 hover:border-white/50 aria-pressed:border-[var(--zm-action)] aria-pressed:ring-1 aria-pressed:ring-[var(--zm-action)]"
              onClick={() => setSelected(position ? selected.filter(item => item.id !== photo.id) : [...selected, photo])}>
              <DispatchThumbnail preview={photo.thumbnailUrl} original={photo.imageUrl} alt={photo.pageTitle || label} className="size-full object-contain" />
              <span className={`absolute top-1.5 left-1.5 grid size-5 place-items-center rounded-full text-xs font-medium ${position ? 'bg-[var(--zm-action)] text-[var(--zm-on-action)]' : 'border border-white bg-black/40'}`}>{position || ''}</span>
            </Button>
            <Button type="button" aria-label={`查看${label}`} title="查看原图" onClick={() => setZoom(photo)}
              className="absolute right-0 bottom-0 grid size-10 place-items-center">
              <ZoomIn size={26} className="rounded-md bg-black/65 p-1" />
            </Button>
          </div>;
        })}
      </div> : <div role="status" className="flex min-h-44 flex-col items-center justify-center gap-3 text-white/70">
        {gallery === undefined ? '正在加载图库…' : gallery === null ? <>图库加载失败<Button type="button" variant="secondary" onClick={() => load(page, favorite)}>重试</Button></>
          : favorite ? '还没有收藏的图片' : '图库暂无图片'}
      </div>}
      {gallery && gallery.pagination.total > pageSize && <Pagination label="图库分页" page={page} pages={Math.ceil(gallery.pagination.total / pageSize)} hasNext={gallery.pagination.hasMore} onPage={page => load(page, favorite)} />}
    </div>
    <footer className={modal.footer}>
      <span aria-live="polite" className="text-xs text-white/75 tabular-nums">已选 {selected.length} / {maxBatchSize} 张</span>
      {!!selected.length && <Button type="button" className="text-[var(--zm-action)]" onClick={() => setSelected([])}>清空</Button>}
      <Button type="button" variant="primary" className="ml-auto" disabled={!selected.length} onClick={() => setBatch(selected)}>下一步</Button>
    </footer>
    {zoom && <FeedbackImagePreview image={{ name: '原图', url: zoom.imageUrl }} zoomable close={() => setZoom(undefined)} />}
  </FormDialog>;
}
