"use client";

import { useEffect, useRef, type ReactNode } from "react";
import form from "@/components/FormDialog.module.css";
import styles from "./Market.module.css";

export default function MarketDialog({ titleId, className, confirm = false, onDismiss, children }: {
  titleId: string;
  className: string;
  confirm?: boolean;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div className={styles.backdrop} style={confirm ? { zIndex: 9999 } : undefined}
      onMouseDown={event => { if (event.target === event.currentTarget) onDismiss(); }}>
      <section ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className={`${form.panel} ${className}`}
        onKeyDown={event => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onDismiss();
          }
          if (event.key !== "Tab") return;
          const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
          const next = event.shiftKey ? buttons[buttons.length - 1] : buttons[0];
          const edge = event.shiftKey ? buttons[0] : buttons[buttons.length - 1];
          if (next && edge === document.activeElement) {
            event.preventDefault();
            next.focus();
          }
        }}>
        {children}
      </section>
    </div>
  );
}
