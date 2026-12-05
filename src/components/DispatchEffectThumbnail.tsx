"use client";

import { useState } from "react";
import Button from "./ui/Button";
import styles from "./DispatchEffectThumbnail.module.css";

export function deliveryThumbnail(url: string) {
  return /^\/api\/dispatch\/orders\/[^/]+\/(?:approved-effect|delivery-image)\?/.test(url) ? url + "&preview=1" : url;
}

export default function DispatchEffectThumbnail({ url, name, compact = false, onPreview }: {
  url: string; name: string; compact?: boolean; onPreview: (url: string, name: string) => void;
}) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const display = deliveryThumbnail(url);
  const src = attempt ? display + (display.includes("?") ? "&" : "?") + "retry=" + attempt : display;
  function activate() {
    if (status === "ready") onPreview(url, name);
    else if (status === "error") {
      setStatus("loading");
      setAttempt(attempt + 1);
    }
  }
  return <Button type="button" className={styles.thumb} data-compact={compact} disabled={status === "loading"}
    aria-label={status === "error" ? "重新加载" + name : "放大" + name} onClick={activate}>
    {status !== "error" && <img loading="lazy" decoding="async" src={src} alt="" onLoad={() => setStatus("ready")} onError={() => setStatus("error")}/>}
    {status === "ready" ? <span className={styles.zoom} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6M7 10h6m-3-3v6"/></svg>
    </span> : <span className={styles.notice}>{status === "loading" ? "加载中…" : <>图片未载入<br/><u>重试</u></>}</span>}
  </Button>;
}
