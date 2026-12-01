"use client";

import Image from "next/image";
import { useEffect, useRef } from "react";
import styles from "./FeedbackImagePreview.module.css";

type PreviewImage = { name: string; url: string };

export default function FeedbackImagePreview({ image, close }: { image: PreviewImage; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} className={styles.preview} aria-label={`截图预览：${image.name}`}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); close(); }}
      onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className={styles.previewBody}>
        <div className={styles.previewHeader}>
          <strong>{image.name}</strong>
          <a href={image.url} target="_blank" rel="noreferrer">打开原图</a>
          <button type="button" onClick={close} aria-label="关闭截图预览">关闭</button>
        </div>
        <Image src={image.url} alt={image.name} width={1280} height={960} loading="eager" unoptimized />
      </div>
    </dialog>
  );
}
