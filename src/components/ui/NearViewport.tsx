"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

// The parent reserves the image bounds. Share one observer across the list.
const waitingThumbnails = new WeakMap<Element, () => void>();
let thumbnailObserver: IntersectionObserver | undefined;

export default function NearViewport({ children, eager = false }: { children: ReactNode; eager?: boolean }) {
  const placeholder = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(eager);
  useEffect(() => {
    const node = placeholder.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    thumbnailObserver ??= new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        waitingThumbnails.get(entry.target)?.();
        waitingThumbnails.delete(entry.target);
      }
    }, { rootMargin: "240px 0px" });
    waitingThumbnails.set(node, () => setVisible(true));
    thumbnailObserver.observe(node);
    return () => {
      thumbnailObserver?.unobserve(node);
      waitingThumbnails.delete(node);
    };
  }, []);
  return visible ? children : <span ref={placeholder} className="absolute inset-0" />;
}
