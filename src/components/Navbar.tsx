"use client";

import Button from "@/components/ui/Button";
import PointsIconLabel from "@/components/PointsIconLabel";
import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import NextLink from "next/link";
import { PageLink as Link, usePageNavigation, usePendingPath } from "@/components/PageNavigation";
import { useRouter, usePathname } from "next/navigation";
import { useUser } from "@/contexts/UserContext";
import { showToast } from "@/lib/toast";
import vipStyles from "@/components/VipAvatarBadge.module.css";
import { AccountAvatar, AccountName } from "@/components/AccountIdentity";
import DiamondAmount from "@/components/DiamondAmount";
import NotificationBell from "@/components/NotificationBell";
import type { DispatchView } from '@/lib/dispatchView';
import FeedbackProblemPanel from "@/components/FeedbackProblemPanel";
import { canAccessDispatchView, canReviewDispatchOrders } from '@/lib/dispatchPermissions';

interface NavbarProps {
  showUserMenu?: boolean;
  alertHost?: HTMLElement | null;
  alertView?: DispatchView;
  onHome?: () => void;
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

export default function Navbar({ showUserMenu = true, alertHost, alertView, onHome }: NavbarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { user, logout } = useUser();
  const navigate = usePageNavigation();
  const pending = usePendingPath();
  const [pluginConnection, setPluginConnection] = useState<"checking" | "connected" | "disconnected">("checking");
  const pluginReady = pluginConnection === "connected";
  const [pluginVersion, setPluginVersion] = useState<string | null>(null);
  const [latestPluginVersion, setLatestPluginVersion] = useState<string | null>(
    null,
  );
  const [walletDetails, setWalletDetails] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const accountButton = useRef<HTMLButtonElement | null>(null);
  const orderLinks = user && alertView ? (["hall", "accepted", "mine"] as const)
    .filter(view => view !== alertView && canAccessDispatchView(user, view))
    .map(view => ({ href: `/dispatch?view=${view}`, label: {
      hall: canReviewDispatchOrders(user) ? "审核工作台" : "接单大厅", accepted: "我接的单", mine: "我的派单",
    }[view] })) : [{ href: "/dispatch", label: "临摹画图" }];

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

  const pluginStatus = pluginReady
    ? (pluginNeedsUpdate ? "已连接 · 可更新" : "已连接")
    : (pluginConnection === "checking" ? "检测中" : "未连接");

  const logoPath = "/market";

  useEffect(() => {
    if (!user?.id || document.hidden) return;
    const network = (navigator as Navigator & {connection?: {saveData?: boolean; effectiveType?: string}}).connection;
    if (network?.saveData || network?.effectiveType?.includes('2g')) return;
    // Warm route assets only. Personal lists are requested on click.
    return scheduleIdleTask(() => {
      if (document.hidden) return;
      const paths = ['/home', '/dispatch', '/market'];
      for (const path of paths.includes(pathname) ? paths : [logoPath]) {
        if (path !== pathname) router.prefetch(path);
      }
    }, 180);
  }, [pathname, router, user?.id]);

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      const { pushStopped } = await logout();
      if (pushStopped) showToast("已退出登录，当前为游客模式", "info");
      else showToast("已退出登录，推送关闭未确认，请在系统设置中关闭通知", "error");
    } catch {
      setLoggingOut(false);
      showToast("退出登录失败，请重试", "error");
    }
  };

  useEffect(() => {
    let connectionTimer: number;
    const expireConnection = (delay: number) => {
      window.clearTimeout(connectionTimer);
      connectionTimer = window.setTimeout(() => setPluginConnection("disconnected"), delay);
    };
    const ping = () => {
      window.postMessage({ source: "zaomeng-web", type: "ZAOMENG_EXTENSION_PING" }, window.location.origin);
      expireConnection(2200);
    };
    const handler = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data as {
        source?: string;
        type?: string;
        payload?: { version?: string } | null;
      };
      if (
        data?.source === "zaomeng-extension" &&
        data.type === "ZAOMENG_EXTENSION_READY"
      ) {
        setPluginConnection("connected");
        // The extension also sends READY heartbeats while the page is open.
        expireConnection(30000);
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

    }, 1800);

    window.addEventListener("message", handler);
    window.addEventListener("focus", ping);
    ping();
    return () => {
      cancelDeferredPluginStatus();
      window.clearTimeout(connectionTimer);
      window.removeEventListener("focus", ping);
      window.removeEventListener("message", handler);
    };
  }, []);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!accountMenuRef.current?.contains(event.target as Node)) setAccountMenuOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !alertView) return;
      setAccountMenuOpen(false);
      accountButton.current?.focus({preventScroll:true});
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [accountMenuOpen, alertView]);

  return (
    <>
      <nav className={alertView ? 'fixed inset-x-0 top-0 z-[120] border-b border-white/10 bg-[#1e1e21] px-2 sm:px-6' : "fixed inset-x-0 top-0 z-[120] border-b border-white/[0.08] bg-[#030b14]/82 px-3 py-1.5 shadow-[0_10px_28px_rgba(0,0,0,0.22)] backdrop-blur-2xl sm:px-6 sm:py-2"}>
        <div className={alertView ? 'mx-auto flex h-[51px] max-w-[1780px] items-center justify-between gap-1 sm:h-[61px]' : "mx-auto flex max-w-[92vw] items-center justify-between gap-2 2xl:max-w-[1780px]"}>
          <div className="flex min-w-0 items-center gap-1 sm:gap-2">
          <NextLink
            href={logoPath}
            prefetch={false}
            aria-label="造梦AI，返回首页"
            aria-busy={pending === logoPath}
            onNavigate={event => {
              event.preventDefault();
              if (pending === logoPath) return;
              if (pathname === logoPath) {
                onHome?.();
                window.scrollTo({ top: 0, behavior: "smooth" });
                if (!pending && !window.location.search && !window.location.hash) return;
              }
              navigate(logoPath);
            }}
            onPointerEnter={event => {
              if (event.pointerType === 'mouse' && logoPath !== pathname) router.prefetch(logoPath);
            }}
            className="group flex shrink-0 items-center gap-2 rounded-full px-1.5 py-0.5 transition-colors hover:bg-white/[0.04] sm:gap-2.5 sm:px-2"
          >
            <Image
              src="/assets/32.png"
              alt="Logo"
              width={32}
              height={32}
              className="h-7 w-7 rounded-lg border border-purple-500/30 object-cover"
            />
            <h1 className={alertView ? 'whitespace-nowrap text-base font-bold text-white' : "whitespace-nowrap bg-gradient-to-r from-purple-400 to-blue-400 bg-clip-text text-lg font-bold text-transparent transition-all group-hover:from-purple-300 group-hover:to-blue-300 sm:text-xl"}>
              造梦AI
            </h1>
          </NextLink>

            {!alertView && <div className="group/plugin relative">
            <Link href="/plugin" prefetch={false} onPointerEnter={() => router.prefetch('/plugin')} onFocus={() => router.prefetch('/plugin')}
              aria-label={`浏览器插件，${pluginStatus}`} aria-describedby="navbar-plugin-tip"
              className="relative grid h-8 w-8 shrink-0 place-items-center rounded-lg text-white/70 hover:bg-white/10 hover:text-white">
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h5a2.5 2.5 0 1 1 5 0h5v5a2.5 2.5 0 1 1 0 5v4h-5a2.5 2.5 0 1 0-5 0H4v-5a2.5 2.5 0 1 0 0-5z"/></svg>
              <span aria-hidden="true" className={`absolute right-0.5 top-0.5 h-2 w-2 rounded-full ring-2 ring-[#070d16] ${pluginReady ? "bg-emerald-400" : pluginConnection === "checking" ? "bg-slate-400" : "bg-rose-400"}`} />
            </Link>
              <div id="navbar-plugin-tip" role="tooltip" className="invisible absolute left-0 top-full z-10 w-44 pt-2 opacity-0 transition-opacity group-hover/plugin:visible group-hover/plugin:opacity-100 group-focus-within/plugin:visible group-focus-within/plugin:opacity-100">
                <div className="rounded-xl border border-white/12 bg-[#0b1522] px-3 py-2 text-xs leading-5 text-white/75 shadow-lg">
                  <p className="font-medium text-white">采图插件 · {pluginStatus}</p>
                  <p>{pluginNeedsUpdate ? "点击更新插件，获取最新版采图功能。" : pluginReady ? "右键网页图片，即可保存到造梦图库。" : "点击查看安装步骤，连接后即可右键采图。"}</p>
                </div>
              </div>
            </div>}
          </div>

          {/* 右侧用户菜单 */}
          {showUserMenu && !user && (
            <div className="flex shrink-0 items-center gap-1 sm:gap-2">
              <FeedbackProblemPanel
                triggerLabel="在线客服"
                triggerClassName="inline-flex whitespace-nowrap rounded-full px-1 py-1.5 text-xs font-semibold text-white/65 transition-colors hover:bg-white/[0.06] hover:text-white sm:px-3"
              />
              <Link
                href={`/login?next=${encodeURIComponent(pathname || "/market")}`}
                prefetch
                className="group inline-flex items-center gap-2 rounded-full border border-cyan-200/18 bg-white/[0.065] px-3.5 py-1.5 text-xs font-semibold text-white/82 shadow-[0_14px_34px_rgba(0,0,0,0.22),inset_0_1px_0_rgba(255,255,255,0.08)] backdrop-blur-xl transition hover:border-cyan-100/34 hover:bg-white/[0.11] hover:text-white sm:px-4 sm:py-2 sm:text-sm"
              >
                <span>登录/注册</span>
                <span className="hidden h-5 w-5 place-items-center rounded-full bg-white text-black transition group-hover:bg-cyan-50 min-[380px]:grid">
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

          {user && (
            <div className="flex shrink-0 items-center gap-1 sm:gap-3">
              <NotificationBell alertHost={alertHost} alertView={alertView} key={user.id} onOpen={() => setAccountMenuOpen(false)} />

              {/* The review dialog can close under the pointer directly over this trigger. */}
              {showUserMenu && <div ref={accountMenuRef} className={alertView ? 'relative' : 'group relative'}
                onBlur={event => {
                  if (alertView && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setAccountMenuOpen(false);
                }}>
                <Button
                  ref={accountButton}
                  type="button"
                  onClick={() => setAccountMenuOpen((current) => !current)}
                  aria-label={(user.vipCents ?? 0) > 0 ? "打开个人菜单，VIP 用户" : "打开个人菜单"}
                  aria-haspopup="menu"
                  aria-expanded={accountMenuOpen}
                  data-vip={(user.vipCents ?? 0) > 0}
                  className={`${vipStyles.account} flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.06] p-0.5 backdrop-blur-md transition-all hover:border-white/18 hover:bg-white/[0.12] focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-200/60 sm:gap-3 sm:py-0.5 sm:pl-0.5 sm:pr-3`}
                >
                  <AccountAvatar account={user} size={32}/>
                  <span className={`hidden text-sm font-medium text-white/85 sm:inline-flex ${alertView ? 'max-w-28' : 'max-w-[225px]'}`}>
                    <AccountName name={user.username} singleLine/>
                  </span>
                  <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className={`mr-1 hidden h-3.5 w-3.5 text-white/38 transition-transform group-hover:rotate-180 group-focus-within:rotate-180 sm:block ${accountMenuOpen ? 'rotate-180' : ''}`}><path d="m5 7.5 5 5 5-5" /></svg>
                </Button>
                <div className={`fixed right-2 top-[52px] z-[145] w-[min(calc(100vw-16px),320px)] transition duration-150 sm:absolute sm:right-0 sm:top-full sm:w-[min(90vw,320px)] sm:pt-2 ${accountMenuOpen ? "visible opacity-100" : "invisible opacity-0"} ${!accountMenuOpen && alertView ? 'pointer-events-none' : ''} sm:group-hover:visible sm:group-hover:opacity-100 sm:group-focus-within:visible sm:group-focus-within:opacity-100`}>
                  <div role="menu" aria-label="个人菜单" className="max-h-[min(76vh,560px)] overflow-y-auto rounded-[1.25rem] border border-white/[0.12] bg-[#07111d]/96 text-white shadow-[0_22px_64px_rgba(0,0,0,0.45)] backdrop-blur-2xl">
                    <div className="border-b border-white/10 px-4 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs tabular-nums text-amber-200">
                          <span aria-hidden="true">积分</span><PointsIconLabel points={user.points} />
                        </span>
                        <Button type="button" aria-expanded={walletDetails} aria-controls="diamond-balance-help"
                          onPointerEnter={e => { if (e.pointerType === "mouse") setWalletDetails(true); }}
                          onPointerLeave={e => { if (e.pointerType === "mouse") setWalletDetails(false); }}
                          onFocus={() => setWalletDetails(true)} onBlur={() => setWalletDetails(false)} onClick={() => setWalletDetails(true)}
                          onKeyDown={e => { if (e.key === "Escape") setWalletDetails(false); }}
                          className="inline-flex items-center gap-1 whitespace-nowrap rounded py-1 text-xs tabular-nums text-cyan-200 hover:text-cyan-50">
                          钻石 <DiamondAmount cents={(user.ordinaryCents || 0) + (user.vipCents || 0)}/>
                        </Button>


                      </div>
                      {walletDetails && <div id="diamond-balance-help" className="mt-2 rounded-lg bg-white/[0.06] p-2.5 text-xs leading-5 text-white/75">VIP 余额 <DiamondAmount cents={user.vipCents || 0}/> · 普通余额 <DiamondAmount cents={user.ordinaryCents || 0}/><br />VIP 余额够付整单折后价时，派单、图市买图享九折。</div>}
                    </div>
                    <div data-vip={(user.vipCents ?? 0) > 0} className={`${vipStyles.identity} flex items-center gap-3 border-b border-white/[0.08] px-4 py-3`}>
                      <AccountAvatar account={user} size={40}/>
                      <div className="min-w-0 flex-1"><p className="text-sm font-semibold text-white"><AccountName name={user.username}/></p><p className="mt-1 truncate text-[11px] text-white/42">{user.email || "个人账户"}</p></div>
                    </div>
                    <div className="space-y-2 px-3 py-2.5">
                      {[
                        {
                          label: "账户",
                          items: [
                            { href: "/profile", label: "个人信息" },
                            { href: "/profile/security", label: "安全中心" },
                            ...orderLinks,
                            ...(alertView ? [{ href: '/plugin', label: '浏览器插件' }] : []),
                          ],
                        },
                        {
                          label: "积分与账户",
                          items: [
                            { href: "/profile/transactions", label: "账户明细" },
                            { href: "/profile/recharge", label: "充值中心" },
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
                                prefetch={false}
                                onPointerEnter={event => { if (event.pointerType === 'mouse' && item.href !== pathname) router.prefetch(item.href); }}
                                onFocus={event => { if (event.currentTarget.matches(':focus-visible') && item.href !== pathname) router.prefetch(item.href); }}
                                role="menuitem"
                                onNavigate={() => setAccountMenuOpen(false)}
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
                      <Button type="button" role="menuitem" onClick={() => { setAccountMenuOpen(false); setFeedbackOpen(true); }} className="w-full rounded-lg bg-white/[0.045] px-2.5 py-2 text-center text-xs text-white/58 transition hover:bg-white/[0.09] hover:text-white">在线客服</Button>
                      <Button type="button" role="menuitem" disabled={loggingOut} onClick={handleLogout} className="w-full rounded-lg bg-white/[0.045] px-2.5 py-2 text-center text-xs text-white/58 transition hover:bg-rose-400/[0.1] hover:text-rose-100">{loggingOut ? '正在退出…' : '退出登录'}</Button>
                    </div>
                  </div>
                </div>
              </div>}

            </div>
          )}
        </div>
      </nav>
      <div className={alertView ? 'h-[52px] sm:h-[62px]' : 'h-[52px] sm:h-[57px]'} aria-hidden="true" />
      {user ? <FeedbackProblemPanel showTrigger={false} open={feedbackOpen} onOpenChange={setFeedbackOpen} /> : null}
    </>
  );
}
