"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import FeedbackProblemPanel from "@/components/FeedbackProblemPanel";
import Navbar from "@/components/Navbar";

function SupportContent() {
  const ticket = useSearchParams().get("ticket");
  return (
    <div className="min-h-screen bg-[#05060b] text-white">
      <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(circle_at_35%_-10%,rgba(34,211,238,0.18),transparent_32rem),linear-gradient(180deg,rgba(255,255,255,0.04),transparent_24rem)]" />
      <div className="relative z-10">
        <Navbar />
        <main className="mx-auto flex min-h-[calc(100vh-57px)] w-full max-w-4xl flex-col items-center justify-center px-4 pb-24 pt-12 text-center sm:px-6">
          <p className="text-sm font-medium text-cyan-100/70">Feedback</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-normal text-white sm:text-5xl">反馈问题</h1>
          <p className="mt-4 max-w-xl text-sm leading-7 text-white/50">
            已为你打开反馈浮层。登录用户可以提交反馈并关联订单；未登录用户可以查看在线客服信息。
          </p>
        </main>
        <FeedbackProblemPanel key={ticket} ticketId={ticket} defaultOpen showTrigger={false} initialPage="/support" />
      </div>
    </div>
  );
}

export default function SupportPage() {
  return <Suspense><SupportContent /></Suspense>;
}
