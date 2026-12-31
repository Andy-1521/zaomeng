import type { ComponentProps } from "react";
import { X } from 'lucide-react';
import Button from "./Button";
import styles from "./CloseButton.module.css";

type Props = Omit<ComponentProps<"button">, "children"> & { "aria-label": string };

export default function CloseButton({ className, type = "button", ...props }: Props) {
  return <Button title={props['aria-label']} {...props} type={type} className={[styles.close, className].filter(Boolean).join(" ")}>
    <X size={17} aria-hidden/>
  </Button>;
}
