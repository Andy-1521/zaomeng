"use client";

import Link from "next/link";
import { usePageNavigation, usePendingPath } from "@/components/PageNavigation";
import { useRouter } from "next/navigation";
import { useUser } from "@/contexts/UserContext";
import { canReviewDispatchOrders } from "@/lib/dispatchPermissions";
import { DISPATCH_HALL_HREF, DISPATCH_REVIEW_TITLE, DISPATCH_TITLE } from "@/lib/dispatchView";
import MarketIcon from "@/components/MarketIcon";
import { ClipboardCheck, LoaderCircle, PenTool } from "lucide-react";

type SidebarTabType = "market" | "material-library" | "dispatch" | "reviews";

interface SidebarProps {
  activeTab: SidebarTabType;
}

export default function Sidebar({ activeTab }: SidebarProps) {
  const router = useRouter();
  const { workspaceIdentity, isLoading } = useUser();
  const navigate = usePageNavigation();
  const pending = usePendingPath();
  const review = !!workspaceIdentity && canReviewDispatchOrders(workspaceIdentity);
  const tabs: Array<{
    id: SidebarTabType;
    href: string;
    name: string;
    icon: React.ReactNode;
  }> = [
    {
      id: "market",
      href: "/market",
      name: "图市",
      icon: <MarketIcon />,
    },
    {
      id: "material-library",
      href: "/home",
      name: "图库",
      icon: (
        <svg
          className="w-5 h-5"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
          />
        </svg>
      ),
    },
    {
      id: "dispatch",
      href: review ? "/dispatch?view=mine" : "/dispatch",
      name: DISPATCH_TITLE,
      icon: <PenTool aria-hidden="true" className="size-5" />,
    },
  ];
  if (review) tabs.push({id: 'reviews', href: DISPATCH_HALL_HREF, name: DISPATCH_REVIEW_TITLE,
    icon: <ClipboardCheck aria-hidden="true" className="size-5" />});

  return (
    <nav aria-label="工作区" className="fixed inset-x-0 bottom-0 z-[70] flex items-center justify-center gap-2 border-t border-white/10 bg-[#080b10] px-2 pt-1 pb-[max(4px,env(safe-area-inset-bottom))] sm:left-6 sm:right-auto sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2 sm:flex-col sm:gap-4 sm:border-0 sm:bg-transparent sm:py-6">
      {tabs.map((tab) => {
        const active = activeTab === tab.id;
        const login = tab.id !== "market" && !isLoading && !workspaceIdentity;
        const href = login ? `/login?next=${encodeURIComponent(tab.href)}` : tab.href;
        const busy = pending === href;
        const className = `
          relative flex h-12 max-w-32 flex-1 flex-col items-center justify-center gap-1 whitespace-nowrap rounded-lg transition-colors active:bg-white/20 aria-busy:bg-white/15 aria-busy:text-white sm:h-auto sm:w-14 sm:flex-none sm:gap-2 sm:rounded-2xl sm:py-3
          ${active
            ? "bg-white/10 text-white sm:bg-white/20 sm:backdrop-blur-xl"
            : "text-white/60 hover:bg-white/10 hover:text-white hover:backdrop-blur-md"}
        `;
        const label = <span className="text-xs font-medium">{tab.name}</span>;
        return <Link
          key={tab.id}
          href={href}
          prefetch={false}
          aria-current={active ? "page" : undefined}
          aria-busy={busy}
          onPointerEnter={event => { if (!active && event.pointerType === "mouse") router.prefetch(href); }}
          onFocus={event => { if (!active && event.currentTarget.matches(":focus-visible")) router.prefetch(href); }}
          onNavigate={event => {
            event.preventDefault();
            if (busy) return;
            if (!pending && active) {
              if ((tab.id === 'dispatch' || tab.id === 'reviews') && window.location.pathname + window.location.search !== href) {
                navigate(href);
                return;
              }
              window.scrollTo({ top: 0, behavior: "smooth" });
              return;
            }
            navigate(active ? window.location.href : href);
          }}
          className={className}
        >
          {busy ? <LoaderCircle aria-hidden className="size-5 animate-spin motion-reduce:animate-none" /> : tab.icon}
          {label}
        </Link>;
      })}
    </nav>
  );
}
