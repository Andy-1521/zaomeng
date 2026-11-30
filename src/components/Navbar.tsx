"use client";

import PointsIconLabel from "@/components/PointsIconLabel";
import { formatDiamonds } from "@/lib/diamondWallet";
import { useCallback, useEffect, useRef, useState } from "react";
import Image, { type ImageLoaderProps, type ImageProps } from "next/image";
import Link from "next/link";
import { useRouter, usePathname } from "next/navigation";
import { useUser } from "@/contexts/UserContext";
import { showToast } from "@/lib/toast";
import { getNotificationPanelClassName } from "@/lib/notificationPanelClassName";
import { DISPATCH_HALL_HREF } from "@/lib/dispatchView";
import FeedbackProblemPanel from "@/components/FeedbackProblemPanel";

interface NavbarProps {
  showUserMenu?: boolean;
}

const passthroughImageLoader = ({ src }: ImageLoaderProps) => src;

function SafeImage({ alt, ...props }: Omit<ImageProps, "loader">) {
  return (
    <Image {...props} alt={alt} loader={passthroughImageLoader} unoptimized />
  );
}

function scheduleIdleTask(callback: () => void, timeout = 900) {
  if (typeof window === "undefined") return () => undefined;

  let idleId: number | null = null;
  const timerId = globalThis.setTimeout(() => {
    if ("requestIdleCallback" in window) {
      idleId = window.requestIdleCallback(callback, { timeout });
      return;
    }

    callback();
  }, timeout);

  return () => {
    globalThis.clearTimeout(timerId);
    if (idleId !== null) {
      window.cancelIdleCallback(idleId);
    }
  };
}

type NotificationItem = {
  id: string;
  kind: "market" | "support" | "dispatch" | "admin-market" | "admin-support" | "admin-dispatch";
  title: string;
  description: string;
  href: string;
  status?: string;
  tone: "info" | "success" | "warning" | "danger";
  createdAt?: string | null;
  actionable?: boolean;
};

async function readNotifications() {
  const response = await fetch("/api/notifications", { credentials: "include" });
  const text = await response.text().catch(() => "");
  if (!response.ok || !text.trim()) {
    return { items: [] as NotificationItem[], actionableCount: 0, totalCount: 0, unavailable: true };
  }

  try {
    const result = JSON.parse(text) as {
      success?: boolean;
      data?: { items?: NotificationItem[]; actionableCount?: number; totalCount?: number };
    };
    if (!result.success || !result.data) {
      return { items: [] as NotificationItem[], actionableCount: 0, totalCount: 0, unavailable: true };
    }
    return {
      items: Array.isArray(result.data.items) ? result.data.items : [],
      actionableCount: Number(result.data.actionableCount || 0),
      totalCount: Number(result.data.totalCount || 0),
      unavailable: false,
    };
  } catch {
    return { items: [] as NotificationItem[], actionableCount: 0, totalCount: 0, unavailable: true };
  }
}

function notificationToneClass(tone: NotificationItem["tone"]) {
  if (tone === "success") return "border-emerald-300/20 bg-emerald-400/10 text-emerald-100";
  if (tone === "warning") return "border-amber-300/20 bg-amber-400/10 text-amber-100";
  if (tone === "danger") return "border-rose-300/20 bg-rose-400/10 text-rose-100";
  return "border-cyan-300/18 bg-cyan-400/10 text-cyan-100";
}

function notificationDotClass(tone: NotificationItem["tone"]) {
  if (tone === "success") return "bg-emerald-300 shadow-[0_0_12px_rgba(110,231,183,0.55)]";
  if (tone === "warning") return "bg-amber-300 shadow-[0_0_12px_rgba(252,211,77,0.55)]";
  if (tone === "danger") return "bg-rose-300 shadow-[0_0_12px_rgba(253,164,175,0.55)]";
  return "bg-cyan-300 shadow-[0_0_12px_rgba(103,232,249,0.55)]";
}

export default function Navbar({ showUserMenu = true }: NavbarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { user, logout } = useUser();
  const [pluginReady, setPluginReady] = useState(false);
  const [pluginVersion, setPluginVersion] = useState<string | null>(null);
  const [latestPluginVersion, setLatestPluginVersion] = useState<string | null>(
    null,
  );
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [notificationCount, setNotificationCount] = useState(0);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [notificationsUnavailable, setNotificationsUnavailable] = useState(false);
  const notificationRef = useRef<HTMLDivElement | null>(null);
  const [walletDetails, setWalletDetails] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);

  const compareVersions = (left: string, right: string) => {
    const leftParts = left.split(".").map((part) => Number(part) || 0);
    const rightParts = right.split(".").map((part) => Number(part) || 0);
    const maxLength = Math.max(leftParts.length, rightParts.length);
    for (let index = 0; index < maxLength; index += 1) {
      const diff = (leftParts[index] || 0) - (rightParts[index] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  };

  const pluginNeedsUpdate =
    pluginReady &&
    latestPluginVersion &&
    (!pluginVersion || compareVersions(pluginVersion, latestPluginVersion) < 0);

  const handleLogoClick = () => {
    const targetPath = user?.id ? "/home" : "/market";
    if (pathname === targetPath) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    router.push(targetPath);
  };

  const handleLogout = async () => {
    await logout();
    showToast("已退出登录，当前为游客模式", "info");
    router.replace("/market");
    router.refresh();
  };

  useEffect(() => {
    router.prefetch("/home");
    router.prefetch("/plugin");
    router.prefetch("/profile");
    router.prefetch("/profile/security");
    router.prefetch("/profile/transactions");
    router.prefetch("/profile/recharge");
    router.prefetch("/dispatch?view=mine");
    router.prefetch(DISPATCH_HALL_HREF);
    router.prefetch("/admin/generations");
    router.prefetch("/market");
    router.prefetch("/market?tab=pending");

    const handler = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as {
        source?: string;
        type?: string;
        payload?: { version?: string } | null;
      };
      if (
        data?.source === "zaomeng-extension" &&
        data.type === "ZAOMENG_EXTENSION_READY"
      ) {
        setPluginReady(true);
        setPluginVersion(data.payload?.version || null);
      }
    };

    const cancelDeferredPluginStatus = scheduleIdleTask(() => {
      fetch("/api/plugin/version", { credentials: "include" })
        .then((response) => (response.ok ? response.json() : null))
        .then((result) => {
          const version = result?.data?.version;
          if (typeof version === "string" && version.trim()) {
            setLatestPluginVersion(version);
          }
        })
        .catch(() => undefined);

      window.postMessage(
        { source: "zaomeng-web", type: "ZAOMENG_EXTENSION_PING" },
        window.location.origin,
      );
    }, 1800);

    window.addEventListener("message", handler);
    return () => {
      cancelDeferredPluginStatus();
      window.removeEventListener("message", handler);
    };
  }, [router]);

  const refreshNotifications = useCallback(() => {
    if (!user?.id) {
      setNotifications([]);
      setNotificationCount(0);
      return;
    }

    void readNotifications()
      .then((result) => {
        setNotifications(result.items);
        setNotificationCount(result.actionableCount || result.totalCount || result.items.length);
        setNotificationsUnavailable(result.unavailable);
      })
      .catch(() => {
        setNotifications([]);
        setNotificationCount(0);
        setNotificationsUnavailable(true);
      });
  }, [user?.id]);

  useEffect(() => {
    if (!user?.id) {
      setNotifications([]);
      setNotificationCount(0);
      setNotificationsUnavailable(false);
      setNotificationOpen(false);
      return;
    }

    const cancelInitialLoad = scheduleIdleTask(refreshNotifications, 700);
    const intervalId = globalThis.setInterval(refreshNotifications, 60_000);
    window.addEventListener("marketPendingChanged", refreshNotifications);
    window.addEventListener("supportTicketsChanged", refreshNotifications);
    window.addEventListener("dispatchOrdersChanged", refreshNotifications);

    return () => {
      cancelInitialLoad();
      globalThis.clearInterval(intervalId);
      window.removeEventListener("marketPendingChanged", refreshNotifications);
      window.removeEventListener("supportTicketsChanged", refreshNotifications);
      window.removeEventListener("dispatchOrdersChanged", refreshNotifications);
    };
  }, [refreshNotifications, user?.id]);

  useEffect(() => {
    if (!notificationOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!notificationRef.current?.contains(event.target as Node)) {
        setNotificationOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [notificationOpen]);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!accountMenuRef.current?.contains(event.target as Node)) setAccountMenuOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [accountMenuOpen]);

  return (
    <>
      <nav className="fixed inset-x-0 top-0 z-[120] border-b border-white/[0.08] bg-[#030b14]/82 px-3 py-1.5 shadow-[0_10px_28px_rgba(0,0,0,0.22)] backdrop-blur-2xl sm:px-6 sm:py-2">
        <div className="mx-auto flex max-w-[92vw] items-center justify-between gap-2 2xl:max-w-[1780px]">
          {/* Logo - 点击回到首页 */}
          <button
            onClick={handleLogoClick}
            className="group flex shrink-0 items-center gap-2 rounded-full px-1.5 py-0.5 transition-colors hover:bg-white/[0.04] sm:gap-2.5 sm:px-2"
          >
            <Image
              src="/assets/32.png"
              alt="Logo"
              width={32}
              height={32}
              className="h-7 w-7 rounded-lg border border-purple-500/30 object-cover"
            />
            <h1 className="whitespace-nowrap bg-gradient-to-r from-purple-400 to-blue-400 bg-clip-text text-lg font-bold text-transparent transition-all group-hover:from-purple-300 group-hover:to-blue-300 sm:text-xl">
              造梦AI
            </h1>
          </button>

          {/* 右侧用户菜单 */}
          {showUserMenu && !user && (
            <div className="flex shrink-0 items-center gap-2">
              <FeedbackProblemPanel
                triggerLabel="在线客服"
                triggerClassName="hidden whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-semibold text-white/48 transition-colors hover:bg-white/[0.06] hover:text-white sm:inline-flex"
              />
              <Link
                href={`/login?next=${encodeURIComponent(pathname || "/market")}`}
                prefetch
                className="group inline-flex items-center gap-2 rounded-full border border-cyan-200/18 bg-white/[0.065] px-3.5 py-1.5 text-xs font-semibold text-white/82 shadow-[0_14px_34px_rgba(0,0,0,0.22),inset_0_1px_0_rgba(255,255,255,0.08)] backdrop-blur-xl transition hover:border-cyan-100/34 hover:bg-white/[0.11] hover:text-white sm:px-4 sm:py-2 sm:text-sm"
              >
                <span>登录/注册</span>
                <span className="grid h-5 w-5 place-items-center rounded-full bg-white text-black transition group-hover:bg-cyan-50">
                  <svg
                    className="h-3 w-3"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M5 12h14m0 0-5-5m5 5-5 5"
                    />
                  </svg>
                </span>
              </Link>
            </div>
          )}

          {showUserMenu && user && (
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
              <div ref={notificationRef} className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setNotificationOpen((current) => !current);
                    refreshNotifications();
                  }}
                  className="group grid h-8 w-8 place-items-center rounded-full border border-white/10 bg-white/[0.055] text-white/58 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] transition hover:border-cyan-200/22 hover:bg-white/[0.105] hover:text-white sm:h-9 sm:w-9"
                  aria-label="通知"
                  aria-expanded={notificationOpen}
                >
                  <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M14.86 17.08a2.5 2.5 0 0 1-5.72 0M18 9.75a6 6 0 1 0-12 0c0 3.07-1.12 4.86-2.02 5.82-.47.5-.12 1.43.57 1.43h14.9c.69 0 1.04-.93.57-1.43C19.12 14.61 18 12.82 18 9.75Z" />
                  </svg>
                  {notificationCount > 0 ? (
                    <span className="absolute -right-1 -top-1 grid min-h-4 min-w-4 place-items-center rounded-full border border-[#08111d] bg-rose-400 px-1 text-[10px] font-bold leading-4 text-white shadow-[0_0_16px_rgba(251,113,133,0.58)]">
                      {notificationCount > 9 ? "9+" : notificationCount}
                    </span>
                  ) : null}
                </button>

                {notificationOpen ? (
                  <div className={getNotificationPanelClassName()}>
                    <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
                      <div>
                        <p className="text-sm font-semibold text-white">通知</p>
                        <p className="mt-0.5 text-[11px] text-white/38">反馈、素材审核和派单状态都会在这里提示</p>
                      </div>
                      <span className="rounded-full border border-white/10 bg-white/[0.05] px-2 py-1 text-[10px] text-white/45">
                        {notificationsUnavailable ? "加载失败" : notifications.length > 0 ? `${notifications.length} 条` : "已清空"}
                      </span>
                    </div>
                    <div className="max-h-[380px] overflow-y-auto p-2">
                      {notificationsUnavailable ? (
                        <div className="rounded-2xl border border-amber-300/15 bg-amber-400/[0.06] px-4 py-5 text-center"><p className="text-sm font-medium text-white/78">通知暂时无法加载</p><button type="button" onClick={refreshNotifications} className="mt-3 rounded-full border border-white/10 px-3 py-1.5 text-xs text-white/55 transition hover:bg-white/[0.08] hover:text-white">重试</button></div>
                      ) : notifications.length === 0 ? (
                        <div className="rounded-2xl border border-white/[0.08] bg-white/[0.04] px-4 py-5 text-center">
                          <p className="text-sm font-medium text-white/78">暂无新通知</p>
                          <p className="mt-1 text-xs text-white/38">有反馈回复或素材审核后会自动出现。</p>
                        </div>
                      ) : notifications.map((item) => (
                        <Link
                          key={item.id}
                          href={item.href}
                          prefetch
                          onClick={() => setNotificationOpen(false)}
                          className={`mb-2 flex items-start gap-3 rounded-2xl border px-3 py-3 transition hover:translate-y-[-1px] hover:bg-white/[0.08] ${notificationToneClass(item.tone)}`}
                        >
                          <span className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${notificationDotClass(item.tone)}`} />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center justify-between gap-2">
                              <span className="truncate text-sm font-semibold text-white">{item.title}</span>
                              {item.status ? <span className="shrink-0 rounded-full bg-black/18 px-2 py-0.5 text-[10px] text-white/56">{item.status}</span> : null}
                            </span>
                            <span className="mt-1 line-clamp-2 block text-xs leading-5 text-white/52">{item.description}</span>
                          </span>
                        </Link>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>

              <div ref={accountMenuRef} className={`group relative ${accountMenuOpen ? "account-menu-open" : ""}`}>
                <button
                  type="button"
                  onClick={() => setAccountMenuOpen((current) => !current)}
                  aria-label="打开个人菜单"
                  aria-haspopup="menu"
                  aria-expanded={accountMenuOpen}
                  className="flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.06] p-0.5 backdrop-blur-md transition-all hover:border-white/18 hover:bg-white/[0.12] focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-200/60 sm:gap-3 sm:py-0.5 sm:pl-0.5 sm:pr-3"
                >
                  <SafeImage
                    src={user.avatar || "/images/avatar.png"}
                    alt="用户头像"
                    width={36}
                    height={36}
                    className="h-8 w-8 rounded-full border border-cyan-100/20 object-cover"
                  />
                  <span className="hidden max-w-[150px] truncate text-sm font-medium text-white/84 sm:inline">{user.username}</span>
                  <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="mr-1 hidden h-3.5 w-3.5 text-white/38 transition-transform group-hover:rotate-180 group-focus-within:rotate-180 sm:block"><path d="m5 7.5 5 5 5-5" /></svg>
                </button>
                <div className={`fixed right-2 top-[52px] z-[145] w-[min(calc(100vw-16px),320px)] transition duration-150 sm:absolute sm:right-0 sm:top-full sm:w-[min(90vw,320px)] sm:pt-2 ${accountMenuOpen ? "visible opacity-100" : "invisible opacity-0"} sm:group-hover:visible sm:group-hover:opacity-100 sm:group-focus-within:visible sm:group-focus-within:opacity-100`}>
                  <div role="menu" aria-label="个人菜单" className="max-h-[min(76vh,560px)] overflow-y-auto rounded-[1.25rem] border border-white/[0.12] bg-[#07111d]/96 text-white shadow-[0_22px_64px_rgba(0,0,0,0.45)] backdrop-blur-2xl">
                    <div className="border-b border-white/10 px-4 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <Link href="/profile/recharge" className="text-sm text-cyan-100">钻石 <strong>{formatDiamonds((user.ordinaryCents || 0) + (user.vipCents || 0))}</strong></Link>
                        <span className="flex items-center gap-1 text-sm text-yellow-100">积分 <PointsIconLabel points={user.points} /></span>
                        <button type="button" aria-expanded={walletDetails} onMouseEnter={() => setWalletDetails(true)} onMouseLeave={() => setWalletDetails(false)} onFocus={() => setWalletDetails(true)} onBlur={() => setWalletDetails(false)} onClick={() => setWalletDetails(true)} className="rounded-full border border-white/15 px-2 py-1 text-xs text-amber-200">{user.vipCents ? "VIP" : "余额明细"}</button>
                      </div>
                      {walletDetails && <div className="mt-2 rounded-lg bg-white/[0.06] p-2.5 text-xs leading-5 text-white/75">VIP 余额 {formatDiamonds(user.vipCents || 0)} 钻 · 普通余额 {formatDiamonds(user.ordinaryCents || 0)} 钻<br />VIP 余额够付整单折后价时，派单、图市买图享九折。</div>}
                    </div>
                    <div className="flex items-center gap-3 border-b border-white/[0.08] px-4 py-3">
                      <SafeImage src={user.avatar || "/images/avatar.png"} alt="" width={40} height={40} className="h-10 w-10 shrink-0 rounded-full border border-white/10 object-cover" />
                      <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold text-white">{user.username}</p><p className="mt-1 truncate text-[11px] text-white/42">{user.email || "个人账户"}</p></div>
                    </div>
                    <div className="space-y-2 px-3 py-2.5">
                      {[
                        {
                          label: "账户",
                          items: [
                            { href: "/profile", label: "个人信息" },
                            { href: "/profile/security", label: "安全中心" },
                          ],
                        },
                        {
                          label: "积分与账户",
                          items: [
                            { href: "/profile/transactions", label: "积分明细" },
                            { href: "/profile/recharge", label: "充值中心" },
                          ],
                        },
                        {
                          label: "派单大厅",
                          items: [
                            ...((!user.isDesigner || user.isAdmin) ? [{ href: "/dispatch?view=mine", label: "我的派单" }] : []),
                            ...((user.isDesigner || user.isAdmin) ? [
                              { href: DISPATCH_HALL_HREF, label: "接单大厅" },
                              { href: "/dispatch?view=accepted", label: "我接的单" },
                            ] : []),
                          ],
                        },
                        ...(user.isAdmin
                          ? [{
                              label: "管理",
                              items: [{ href: "/admin/generations", label: "管理员后台" }],
                            }]
                          : []),
                      ].map((section) => (
                        <section key={section.label}>
                          <p className="px-2 pb-1 text-[10px] font-medium text-white/32">{section.label}</p>
                          <div className="grid grid-cols-2 gap-1">
                            {section.items.map((item) => (
                              <Link
                                key={item.href}
                                href={item.href}
                                prefetch
                                role="menuitem"
                                onClick={() => setAccountMenuOpen(false)}
                                className="flex h-8 min-w-0 items-center rounded-lg px-2.5 text-xs text-white/68 transition hover:bg-white/[0.07] hover:text-white"
                              >
                                <span>{item.label}</span>
                              </Link>
                            ))}
                          </div>
                        </section>
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 border-t border-white/[0.08] p-3">
                      <button type="button" role="menuitem" onClick={() => { setAccountMenuOpen(false); setFeedbackOpen(true); }} className="w-full rounded-lg bg-white/[0.045] px-2.5 py-2 text-center text-xs text-white/58 transition hover:bg-white/[0.09] hover:text-white">反馈问题</button>
                      <button type="button" role="menuitem" onClick={handleLogout} className="w-full rounded-lg bg-white/[0.045] px-2.5 py-2 text-center text-xs text-white/58 transition hover:bg-rose-400/[0.1] hover:text-rose-100">退出登录</button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="group relative">
                <Link
                  href="/plugin"
                  prefetch
                  className={`flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-1 text-[10px] transition-colors sm:gap-2 sm:px-3 sm:text-xs ${pluginNeedsUpdate ? "border-amber-500/35 bg-amber-500/15 text-amber-200 hover:bg-amber-500/20" : pluginReady ? "border-green-500/30 bg-green-500/15 text-green-300 hover:bg-green-500/20" : "border-white/10 bg-white/[0.055] text-white/58 hover:bg-white/[0.1] hover:text-white"}`}
                >
                  <span className={`h-2 w-2 rounded-full ${pluginNeedsUpdate ? "bg-amber-300" : pluginReady ? "bg-green-400" : "bg-white/40"}`} />
                  <span>插件</span><span className="hidden sm:inline">{pluginNeedsUpdate ? "需更新" : pluginReady ? "已连接" : "未连接"}</span>
                </Link>
                <div className="invisible absolute right-0 top-full z-[90] mt-2 hidden w-80 rounded-2xl border border-white/15 bg-black/85 p-4 text-xs text-white/70 opacity-0 transition-all group-hover:visible group-hover:opacity-100 backdrop-blur-xl sm:block">
                  <p className="mb-2 font-medium text-white">插件下载与安装</p>
                  {pluginNeedsUpdate ? <p className="mb-3 rounded-xl border border-amber-300/18 bg-amber-400/[0.08] px-3 py-2 leading-5 text-amber-100">当前插件版本{pluginVersion ? ` v${pluginVersion}` : "较旧"}，最新版本 v{latestPluginVersion}。请重新下载并安装插件。</p> : null}
                  <p className="leading-5 text-white/52">支持 Chrome、Edge、Brave、Arc、360 极速。下载后解压安装，刷新页面即可连接。</p>
                  <ol className="list-decimal space-y-1 pl-4"><li>打开 `chrome://extensions/`</li><li>开启开发者模式</li><li>点击“加载已解压的扩展程序”</li><li>选择解压后的 `zaomeng-capture` 目录</li></ol>
                  <p className="mt-3 text-white/45">安装后刷新网站页面，再去目标网页右键保存图片到造梦AI。</p>
                  <Link href="/plugin" prefetch className="mt-3 inline-flex items-center justify-center rounded-xl border border-white/12 bg-white/[0.06] px-3 py-2 text-white transition-colors hover:bg-white/[0.12]">前往插件页面</Link>
                </div>
              </div>
            </div>
          )}
        </div>
      </nav>
      <div className="h-[52px] sm:h-[57px]" aria-hidden="true" />
      {user ? <FeedbackProblemPanel showTrigger={false} open={feedbackOpen} onOpenChange={setFeedbackOpen} /> : null}
    </>
  );
}
