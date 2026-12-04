"use client";

import Button from "@/components/ui/Button";
import { useState } from "react";

type Props = {
  label: string;
  onView: () => void;
} & ({ onDownload?: () => Promise<void>; download?: never } | { onDownload?: never; download: { url: string; name: string } | null });

export default function OrderImageActions({ label, onView, onDownload, download }: Props) {
  const [busy, setBusy] = useState(false);
  const buttonClass = "inline-flex min-h-10 min-w-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-2 text-xs font-medium text-white hover:bg-white/15 focus-visible:outline-cyan-300 sm:px-3";
  const icon = (down: boolean) => <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">{down ? <><path d="M12 3v12m0 0 5-5m-5 5-5-5" /><path d="M4 17v3h16v-3" /></> : <><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m21 15-5-5L5 21" /></>}</svg>;
  return <div role="group" aria-label={label + "操作"} className="absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center rounded-full border border-white/20 bg-black/75 p-0.5 backdrop-blur-md transition-opacity [@media(hover:hover)]:opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
    <Button type="button" title={"查看" + label} aria-label={"查看" + label} className={buttonClass} onClick={onView}>{icon(false)}<span className="hidden sm:inline">查看</span></Button>
    {(onDownload || download) && <span aria-hidden="true" className="h-4 w-px bg-white/25" />}
    {download ? <a href={download.url} download={download.name} title={"下载" + label} aria-label={"下载" + label} className={buttonClass}>
      {icon(true)}<span className="hidden sm:inline">下载</span>
    </a> : onDownload ? <Button type="button" disabled={busy} title={"下载" + label} aria-label={"下载" + label} className={buttonClass + " disabled:opacity-50"} onClick={async () => {
      setBusy(true);
      try { await onDownload(); } finally { setBusy(false); }
    }}>{icon(true)}<span className="hidden sm:inline">{busy ? "准备中" : "下载"}</span></Button> : null}
  </div>;
}
