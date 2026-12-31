import styles from './DispatchBadge.module.css';

export type DispatchTone = 'active' | 'attention' | 'success' | 'info' | 'service' | 'danger' | 'neutral';

export default function DispatchBadge({ tone, children, live }: { tone: DispatchTone; children: string; live?: boolean }) {
  return <span className={styles.badge} data-tone={tone} title={children} aria-live={live ? 'polite' : undefined}>
    <span>{children}</span>
  </span>;
}
