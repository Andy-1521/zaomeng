"use client";

import styles from "./WorkspaceSelect.module.css";

type WorkspaceSelectProps = {
  label: string;
  value: string;
  options: { value: string; label: string; description?: string; disabled?: boolean }[];
  onChange: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  className?: string;
};

export function WorkspaceSelect({ label, value, options, onChange, disabled, autoFocus, className }: WorkspaceSelectProps) {
  return (
    <span className={styles.field}>
      <select autoFocus={autoFocus} aria-label={label} value={value} disabled={disabled}
        className={`${styles.control} ${options.some((item) => item.description) ? styles.detailed : ""} ${className || ""}`}
        onChange={(event) => onChange(event.currentTarget.value)}>
        {options.map((option) => <option disabled={option.disabled} key={option.value} value={option.value} aria-description={option.description} data-description={option.description}>{option.label}</option>)}
      </select>
      <svg className={styles.chevron} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="m4.25 6.25 3.75 3.5 3.75-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

export default WorkspaceSelect;
