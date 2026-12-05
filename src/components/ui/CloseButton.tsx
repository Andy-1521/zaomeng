import type { ComponentProps } from "react";
import Button from "./Button";
import styles from "./CloseButton.module.css";

type Props = Omit<ComponentProps<"button">, "children"> & { "aria-label": string };

export default function CloseButton({ className, type = "button", ...props }: Props) {
  return <Button {...props} type={type} className={[styles.close, className].filter(Boolean).join(" ")}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round"/>
    </svg>
  </Button>;
}
