import styles from "./VipAvatarBadge.module.css";

export function VipShield() {
  return <span aria-hidden="true" className={styles.shield}><i>V</i></span>;
}

export default function VipAvatarBadge({ vipCents, isVip = (vipCents ?? 0) > 0, roundedSquare = false }: { vipCents?: number; isVip?: boolean; roundedSquare?: boolean }) {
  if (!isVip) return null;

  return (
    <span role="img" aria-label="VIP" className={`${styles.frame} ${roundedSquare ? styles.square : ""}`}>
      <span className={styles.corner}><VipShield /></span>
    </span>
  );
}
