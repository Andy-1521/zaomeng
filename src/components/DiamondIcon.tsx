export default function DiamondIcon({ className = "h-5 w-5" }: { className?: string }) {
  return <svg viewBox="0 0 32 30" aria-hidden="true" className={className}>
    <path fill="#8fe6ff" d="M7 4h18l6 8-15 17L1 12z"/>
    <path fill="#e4fbff" d="m7 4 4 8H1z"/>
    <path fill="#92baf7" d="m7 4 9 1-5 7z"/>
    <path fill="#fff" d="m16 5 5 7H11z"/>
    <path fill="#b7ebff" d="m16 5 9-1-4 8z"/>
    <path fill="#75c8ee" d="m25 4 6 8H21z"/>
    <path fill="#659ae4" d="M1 12h10l5 17z"/>
    <path fill="#9ae5ff" d="M11 12h10l-5 17z"/>
    <path fill="#7476d7" d="M21 12h10L16 29z"/>
  </svg>;
}
