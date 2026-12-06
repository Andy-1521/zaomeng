"use client";

import type { CSSProperties } from "react";
import styles from "./WorkspaceSelect.module.css";

type WorkspaceSelectProps = {
  label: string;
  value: string;
  options: { value: string; label: string; description?: string; disabled?: boolean; swatch?: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  className?: string;
};

export function WorkspaceSelect({ label, value, options, onChange, disabled, autoFocus, className }: WorkspaceSelectProps) {
  const swatch = options.find(option => option.value === value)?.swatch;
  return (
    <span className={styles.field}>
      {swatch && <span aria-hidden="true" className={styles.swatch} style={{ backgroundColor: swatch }} />}
      <select autoFocus={autoFocus} aria-label={label} value={value} disabled={disabled}
        className={`${styles.control} ${swatch ? styles.withSwatch : ""} ${options.some((item) => item.description) ? styles.detailed : ""} ${className || ""}`}
        onChange={(event) => onChange(event.currentTarget.value)}>
        {options.map(option => (
          <option key={option.value} value={option.value} disabled={option.disabled}
            data-swatch={option.swatch} aria-description={option.description} data-description={option.description}
            style={option.swatch ? { "--option-swatch": option.swatch } as CSSProperties : undefined}>
            {option.label}
          </option>
        ))}
      </select>
      <svg className={styles.chevron} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="m4.25 6.25 3.75 3.5 3.75-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

export default WorkspaceSelect;
