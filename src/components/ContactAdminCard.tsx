import { PageLink as Link } from "@/components/PageNavigation";

type ContactAdminCardProps = {
  compact?: boolean;
  guest?: boolean;
  className?: string;
};

export default function ContactAdminCard({ compact = false, guest = false, className = '' }: ContactAdminCardProps) {
  if (!guest) return <Link href="/support" className={`inline-flex items-center rounded-lg border border-white/15 px-3 py-2 text-sm text-violet-200 ${className}`}>联系在线客服</Link>;
  return (
    <details className={`group rounded-[1.2rem] border border-cyan-300/14 bg-cyan-400/[0.055] ${compact ? 'px-3 py-3' : 'px-4 py-4'} ${className}`}>
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3">
        <span>
          <span className="block text-sm font-semibold text-cyan-50">在线客服</span>
          <span className="mt-1 block text-xs leading-5 text-cyan-50/48">遇到账号、支付或插件问题时可联系管理员。</span>
        </span>
        <span className="rounded-full border border-cyan-200/20 bg-cyan-300/10 px-3 py-1.5 text-xs font-semibold text-cyan-50 transition group-open:bg-cyan-300/16 group-hover:bg-cyan-300/16">
          <span className="group-open:hidden">联系管理员</span>
          <span className="hidden group-open:inline">收起客服</span>
        </span>
      </summary>

      <div className="mt-3">
        <div className="mt-3 rounded-2xl border border-white/10 bg-black/22 px-3 py-3">
          <p className="text-xs text-white/38">微信</p>
          <p className="mt-1 text-base font-semibold text-white">Kzai-1224</p>
          <p className="mt-2 text-xs leading-5 text-white/46">添加时请说明注册账号、问题类型和相关订单号，方便更快定位。</p>
        </div>
      </div>
    </details>
  );
}
