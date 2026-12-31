import { useEffect, useMemo, useState } from "react";
import DispatchPositionPreview, { type PositionGuide } from "./DispatchPositionPreview";
import FileAction from "@/components/ui/FileAction";
import Button from "@/components/ui/Button";
import Image from "next/image";
import { templateUploadError, orderTemplatePreset, type MaterialTemplate } from "@/lib/dispatchTemplates";

export async function uploadDispatchTemplate(file: File): Promise<{key:string; name:string}> {
  const error = templateUploadError(file);
  if (error) throw new Error(error);
  const body = new FormData();
  body.append('file', file);
  const response = await fetch('/api/dispatch/templates', {method:'POST',body}).catch(() => {
    throw new Error('模板上传中断，请重新上传');
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.key || !result.name) throw new Error(result.message || '模板上传失败，请重试');
  return {key:result.key,name:result.name};
}

type Props = {
  images?: string[]; material: string; value?: MaterialTemplate | null; orderId?: string; allowDownload?: boolean;
  onPreview: (url: string, title: string) => void;
};

export function useTemplateGuide({ material, value, orderId, allowDownload }: Omit<Props, 'images'|'onPreview'>) {
  const uploaded = value && "key" in value ? value : null;
  const preset = orderTemplatePreset(material, value);
  const title = uploaded?.name ?? preset?.filename;
  const fileId = uploaded && encodeURIComponent(uploaded.key.split('/').pop()!);
  const customUrl = fileId && (!orderId || allowDownload)
    ? "/api/dispatch/templates?preview=1&" + (orderId ? `order=${encodeURIComponent(orderId)}&v=${fileId}` : `file=${fileId}`)
    : null;
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ customUrl, attempt }), [customUrl, attempt]);
  const [custom, setCustom] = useState<{ request: typeof request; guide?: PositionGuide } | null>(null);
  useEffect(() => {
    if (!request.customUrl) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    let retryTimer: number | undefined;
    async function load(source: string, canRetry = true) {
      try {
        const response = await fetch(source, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (canRetry && [502, 503, 504].includes(response.status)) {
          retryTimer = window.setTimeout(() => void load(source, false), 500);
          return;
        }
        const width = Number(response.headers.get("X-Canvas-Width"));
        const height = Number(response.headers.get("X-Canvas-Height"));
        if (!response.ok || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new Error("Invalid template preview");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setCustom({ request, guide: { url: objectUrl, width, height, label: "原文件预览" } });
      } catch {
        if (!controller.signal.aborted) setCustom({ request });
      }
    }
    void load(request.customUrl);
    return () => { controller.abort(); window.clearTimeout(retryTimer); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [request]);
  const loaded = custom?.request === request ? custom : null;
  const guide = preset?.guide ?? loaded?.guide;
  const preview = guide?.url ?? (preset && "/assets/case-templates/" + preset.object.slice(0, 16) + ".jpg");
  const download = preset ? "/api/dispatch/templates?id=" + preset.id :
    orderId && uploaded && allowDownload ? "/api/dispatch/templates?order=" + encodeURIComponent(orderId) : null;

  return {title, uploaded, guide, preview, download, loading: Boolean(customUrl && !loaded),
    failed: Boolean(customUrl && loaded && !guide), retry: () => { setCustom(null); setAttempt(value => value + 1); }};
}

export default function DispatchMaterialTemplate({ images = [], material, value, orderId, allowDownload, onPreview }: Props) {
  const [comparing, setComparing] = useState(false);
  const {title, uploaded, guide, preview, download, loading, failed, retry} = useTemplateGuide({material,value,orderId,allowDownload});
  if (!material || !title) return null;
  return <section aria-label="材质模板" className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-white/[.035] p-3">
    <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-3">
    {preview && <Button type="button" aria-label="放大材质模板" title="放大材质模板" aria-haspopup="dialog" onClick={() => onPreview(preview, title)}
      className="grid h-20 w-16 shrink-0 place-items-center focus-visible:outline-violet-300">
      <Image unoptimized src={preview} alt={uploaded ? `${uploaded.name} 预览` : material + "模板预览"} width={64} height={80} className="max-h-20 max-w-16 bg-white object-contain" style={guide ? {
        width: Math.min(64, 80 * guide.width / guide.height), height: "auto", aspectRatio: guide.width / guide.height
      } : { width: "auto", height: "auto" }} /></Button>}
    <div className="min-w-0 space-y-1.5">
      <h3 className="text-xs font-medium text-white/55">{uploaded ? "优先使用上传的 PSD" : "PSD 分层参考"}</h3>
      <p className="break-words text-sm font-semibold text-white/90 [overflow-wrap:anywhere]">{title ?? "未使用模板"}</p>
      {failed && <Button type="button" className="text-xs text-violet-200 underline" onClick={retry}>预览暂不可用 · 重试</Button>}
      {loading && <span role="status" className="text-xs text-white/55">正在读取模板…</span>}
      {guide && images.length > 0 && <Button type="button" onClick={() => setComparing(true)} aria-haspopup="dialog" className="text-xs text-violet-200 underline underline-offset-2">查看稿图对位</Button>}
    </div>
    </div>
    <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
        {download && <FileAction action="template" href={download} />}
    </div>
    {guide && comparing && <DispatchPositionPreview guide={guide} images={images} close={() => setComparing(false)}/>}
  </section>;
}
