"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import FeedbackProblemPanel from "@/components/FeedbackProblemPanel";
import Navbar from "@/components/Navbar";

function SupportContent() {
  const ticket = useSearchParams().get("ticket");
  const [closed, setClosed] = useState<{ ticket: string | null } | null>(null);

  function onOpenChange(open: boolean, activeTicket: string | null) {
    if (open || !ticket) return;
    // Keep the last conversation for the trigger, but allow another link to the same ticket.
    setClosed({ ticket: activeTicket });
    const url = new URL(window.location.href);
    url.searchParams.delete("ticket");
    window.history.replaceState(null, "", url);
  }

  return (
    <div className="min-h-screen bg-[#05060b] text-white">
      <div className="pointer-events-none fixed inset-0 bg-[radial-gradient(circle_at_35%_-10%,rgba(34,211,238,0.18),transparent_32rem),linear-gradient(180deg,rgba(255,255,255,0.04),transparent_24rem)]" />
      <div className="relative z-10">
        <Navbar />
        <main className="mx-auto flex min-h-[calc(100vh-57px)] w-full max-w-4xl flex-col items-center justify-center px-4 pb-24 pt-12 text-center sm:px-6">
          <p className="text-sm font-medium text-cyan-100/70">Support</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-normal text-white sm:text-5xl">在线客服</h1>
          <p className="mt-4 max-w-xl text-sm leading-7 text-white/50">
            登录后可与客服交谈，随时回来查看回复。
          </p>
          <FeedbackProblemPanel key={ticket} ticketId={ticket ?? closed?.ticket} defaultOpen={!!ticket || !closed}
            onOpenChange={onOpenChange} triggerLabel="打开客服会话"
            triggerClassName="zaomeng-ghost-button mt-5 rounded-full px-4 py-2 text-sm" initialPage="/support" />
        </main>
      </div>
    </div>
  );
}

export default function SupportPage() {
  return <Suspense><SupportContent /></Suspense>;
}
