"use client";

import FileAction from "@/components/ui/FileAction";
import { useState } from "react";
import styles from './OrderImageActions.module.css';

type Props = {
  label: string;
  effect?: boolean;
  onView: () => void;
} & ({ onDownload?: () => Promise<void>; download?: never } | { onDownload?: never; download: { url: string; name: string } | null });

export default function OrderImageActions({ label, effect, onView, onDownload, download }: Props) {
  const [busy, setBusy] = useState(false);
  const action = effect ? "effect" : "original";
  return <div role="group" aria-label={label + "操作"} className={styles.actions}>
    <FileAction action="view" iconOnly onClick={onView} />
    {download ? <FileAction action={action} iconOnly href={download.url} download={download.name} /> :
      onDownload && <FileAction action={action} iconOnly disabled={busy} onClick={async () => {
        setBusy(true);
        try { await onDownload(); } finally { setBusy(false); }
      }} />}
  </div>;
}
