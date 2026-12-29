"use client";

import { useState } from "react";
import { ImageOff } from 'lucide-react';

export default function DispatchThumbnail({ preview, original, alt, className, loading }: { preview?: string | null; original: string; alt: string; className: string; loading?: "lazy" | "eager" }) {
  const [failedPreview, setFailedPreview] = useState<string | null>(null);
  const [failedOriginal, setFailedOriginal] = useState<string | null>(null);
  const usePreview = !!preview && preview !== failedPreview;
  if (!usePreview && original===failedOriginal) return <span role="img" aria-label={`${alt} 暂不可用`} title="图片暂不可用"
    className={`${className} grid place-items-center text-white/50`}><ImageOff size={18}/></span>;
  return <img className={className} loading={loading} alt={alt} src={usePreview ? preview : original}
    decoding="async" onError={usePreview ? () => setFailedPreview(preview) : () => setFailedOriginal(original)} />;
}
