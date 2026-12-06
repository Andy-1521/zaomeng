import Button from "./Button";

type Props = {
  label: string;
  page: number;
  pages?: number;
  hasNext: boolean;
  loading?: boolean;
  summary?: string;
  onPage: (page: number) => void;
};

export default function Pagination({ label, page, pages, hasNext, loading, summary, onPage }: Props) {
  return <nav aria-label={label} className="flex flex-wrap items-center justify-center gap-x-3 gap-y-2 py-3 text-xs">
    {summary && <span className="mr-auto text-white/65">{summary}</span>}
    <Button type="button" variant="secondary" disabled={loading || page <= 1} onClick={() => onPage(page - 1)}>上一页</Button>
    <span aria-live="polite" className="tabular-nums text-white/70">{pages == null ? `第 ${page} 页` : `${page} / ${pages}`}</span>
    <Button type="button" variant="secondary" disabled={loading || !hasNext} onClick={() => onPage(page + 1)}>下一页</Button>
  </nav>;
}
