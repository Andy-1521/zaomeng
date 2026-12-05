"use client";

import { useState } from "react";

export default function DispatchThumbnail({ preview, original, alt, className, loading }: { preview?: string | null; original: string; alt: string; className: string; loading?: "lazy" | "eager" }) {
  const [failedPreview, setFailedPreview] = useState<string | null>(null);
  const usePreview = !!preview && preview !== failedPreview;
  return <img className={className} loading={loading} alt={alt} src={usePreview ? preview : original}
    decoding="async" onError={usePreview ? () => setFailedPreview(preview) : undefined} />;
}
