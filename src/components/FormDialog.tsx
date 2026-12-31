"use client";

import { useRef, useEffect, type ReactNode } from "react";
import CloseButton from "./ui/CloseButton";
import styles from "./FormDialog.module.css";

export default function FormDialog({ id, titleId, className, children, close }: {
  id?: string; titleId: string; className: string; children: ReactNode; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    const trigger = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return <dialog id={id} ref={dialog} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); event.stopPropagation(); close(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) close();
    }}
    className={className + " fixed inset-0 m-auto text-white backdrop:bg-black/75 backdrop:backdrop-blur-sm"}>
    {children}
  </dialog>;
}

export function FormDialogHeader({ title, titleId, icon, actions, close, closeLabel, disabled }: {
  title: string; titleId: string; icon?: ReactNode; actions?: ReactNode; close: () => void; closeLabel: string; disabled?: boolean;
}) {
  return <header className={styles.header + " border-b border-white/10"}>
    {icon && <span className={styles.icon} aria-hidden="true">{icon}</span>}
    <h2 id={titleId} title={title}>{title}</h2>
    {actions && <div className="ml-auto flex shrink-0 items-center">{actions}</div>}
    <CloseButton aria-label={closeLabel} onClick={close} disabled={disabled} className={actions ? 'shrink-0' : 'ml-auto'}/>
  </header>;
}
