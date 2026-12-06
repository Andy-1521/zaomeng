"use client";

import FileAction from "@/components/ui/FileAction";
import { useState } from "react";

type Props = {
  label: string;
  effect?: boolean;
  onView: () => void;
} & ({ onDownload?: () => Promise<void>; download?: never } | { onDownload?: never; download: { url: string; name: string } | null });

export default function OrderImageActions({ label, effect, onView, onDownload, download }: Props) {
  const [busy, setBusy] = useState(false);
  const action = effect ? "effect" : "original";
  return <div role="group" aria-label={label + "操作"} className="absolute inset-x-1 top-1/2 flex -translate-y-1/2 flex-wrap items-center justify-center gap-1 transition-opacity [@media(hover:hover)]:opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
    <FileAction action="view" onClick={onView} />
    {download ? <FileAction action={action} href={download.url} download={download.name} /> :
      onDownload && <FileAction action={action} disabled={busy} onClick={async () => {
        setBusy(true);
        try { await onDownload(); } finally { setBusy(false); }
      }} />}
  </div>;
}
