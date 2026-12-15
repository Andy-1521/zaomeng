"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useUserOnPageEntry } from "@/contexts/UserContext";
import Navbar from "@/components/Navbar";
import Sidebar from "@/components/Sidebar";
import TaskHistory from "@/components/TaskHistory";
import QuickCreatePage from "@/components/QuickCreatePage";

export default function HomePage() {
  const pathname = usePathname();
  const router = useRouter();
  const { user, isLoading } = useUserOnPageEntry();
  const [alertHost, setAlertHost] = useState<HTMLDivElement | null>(null);

  // 监听路由变化
  useEffect(() => {
    if (pathname === "/home") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [pathname]);

  useEffect(() => {
    if (isLoading || user?.id) return;

    queueMicrotask(() => {
      router.replace(`/login?next=${encodeURIComponent(pathname || "/home")}`);
    });
  }, [isLoading, pathname, router, user?.id]);

  useEffect(() => {
    if (isLoading || !user?.id) return;

    void fetch("/api/auth/refresh", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: user.id }),
    }).catch((err) => {
      console.error("刷新会话失败:", err);
    });
  }, [isLoading, user?.id]);

  if (isLoading || !user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-black text-white">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-500 mx-auto mb-4"></div>
          <p>{isLoading ? "加载中..." : "正在跳转到登录页..."}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-black relative overflow-hidden">
      <div className="absolute inset-0">
        <div className="absolute inset-0 bg-gradient-to-b from-black via-[#17171f] to-black" />
        <div
          className="absolute inset-0 opacity-20"
          style={{
            backgroundImage: `
            linear-gradient(rgba(147, 51, 234, 0.2) 1px, transparent 1px),
            linear-gradient(90deg, rgba(147, 51, 234, 0.2) 1px, transparent 1px)
          `,
            backgroundSize: "40px 40px",
          }}
        />
      </div>

      {/* 主内容 */}
      <div className="relative z-10">
        {/* 导航栏 */}
        <Navbar alertHost={alertHost} />

        {/* 左侧导航栏 */}
        <Sidebar activeTab="material-library" />

        {/* 右侧任务历史 */}
        <TaskHistory key={user?.id} activeTab="color-extraction" userId={user?.id} />

        {/* 主要内容区 */}
        <div className="px-3 pb-28 sm:pl-20 sm:pr-28 sm:pb-0">
          <div ref={setAlertHost} className="mx-auto max-w-[1828px] px-2 sm:px-6 [&:not(:empty)]:pt-4 [&>aside]:mb-0" />
          <QuickCreatePage key={user?.id} />
        </div>
      </div>
    </div>
  );
}
