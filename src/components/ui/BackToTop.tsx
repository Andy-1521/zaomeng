"use client";

import { useEffect, useState } from "react";
import Button from "./Button";
import styles from "./BackToTop.module.css";

type BackToTopProps = { label: string; className?: string };

export default function BackToTop({ label, className }: BackToTopProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const update = () => setVisible(window.scrollY > 420);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);

  if (!visible) return null;

  return (
    <Button type="button" variant="secondary" aria-label={label} className={`${styles.button} ${className || ""}`}
      onClick={() => window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" })}>
      <svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 20V7m-5 5 5-5 5 5M5 3h14" />
      </svg>
      <span aria-hidden="true" className={styles.label}>回到顶部</span>
    </Button>
  );
}
