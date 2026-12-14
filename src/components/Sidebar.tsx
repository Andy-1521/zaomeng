"use client";

import Button from "@/components/ui/Button";
import { useRouter } from "next/navigation";
import { useUser } from "@/contexts/UserContext";
import MarketIcon from "@/components/MarketIcon";
import { PenTool } from "lucide-react";

type SidebarTabType = "market" | "material-library" | "dispatch";

interface SidebarProps {
  activeTab: SidebarTabType;
  onTabChange: (tab: SidebarTabType) => void;
}

export default function Sidebar({ activeTab, onTabChange }: SidebarProps) {
  const router = useRouter();
  const { user, isLoading } = useUser();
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
      href: "/dispatch",
      name: "临摹图需",
      icon: <PenTool aria-hidden="true" className="size-5" />,
    },
  ];

  return (
    <div className="fixed bottom-4 left-1/2 z-[70] flex -translate-x-1/2 items-center gap-2 rounded-[1.35rem] border border-white/10 bg-black/62 px-2 py-2 shadow-[0_18px_52px_rgba(0,0,0,0.38)] backdrop-blur-2xl sm:left-6 sm:top-1/2 sm:bottom-auto sm:-translate-x-0 sm:-translate-y-1/2 sm:flex-col sm:gap-4 sm:border-0 sm:bg-transparent sm:px-2 sm:py-6 sm:shadow-none sm:backdrop-blur-none">
      {tabs.map((tab) => (
        <Button
          key={tab.id}
          aria-current={activeTab === tab.id ? "page" : undefined}
          onClick={() => {
            if (tab.id !== "market" && isLoading) return;
            if (tab.id !== "market" && !user?.id) {
              router.push(`/login?next=${tab.href}`);
              return;
            }
            onTabChange(tab.id);
            router.push(tab.href);
          }}
          className={`
            relative flex w-[4.25rem] flex-col items-center gap-1.5 whitespace-nowrap rounded-2xl py-2.5 transition-all sm:w-14 sm:gap-2 sm:py-3
            ${
              activeTab === tab.id
                ? "bg-white/20 text-white backdrop-blur-xl"
                : "text-white/60 hover:bg-white/10 hover:text-white hover:backdrop-blur-md"
            }
          `}
        >
          {tab.icon}
          <span className="text-xs font-medium">{tab.name}</span>
        </Button>
      ))}
    </div>
  );
}
