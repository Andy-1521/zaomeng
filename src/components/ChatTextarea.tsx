"use client";

import { useRef, type ComponentPropsWithRef } from "react";

type ChatTextareaProps = ComponentPropsWithRef<"textarea"> & { enterToSend?: boolean };

export default function ChatTextarea({ enterToSend = true, title, className = "", onKeyDown,
  onCompositionStart, onCompositionEnd, ...props }: ChatTextareaProps) {
  const composing = useRef(false);
  return <textarea {...props}
    title={title ?? (enterToSend ? "回车发送，Shift + 回车换行" : undefined)}
    className={`block w-full rounded-xl border-0 bg-transparent text-sm leading-6 outline-none ${className || "resize-none"}`}
    onCompositionStart={event => { composing.current = true; onCompositionStart?.(event); }}
    onCompositionEnd={event => { composing.current = false; onCompositionEnd?.(event); }}
    onKeyDown={event => {
      onKeyDown?.(event);
      if (event.defaultPrevented || !enterToSend || event.key !== "Enter" || event.shiftKey ||
          composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat) event.currentTarget.form?.requestSubmit();
    }} />;
}
