"use client";

import Button from "@/components/ui/Button";
import { useState, useEffect, type ChangeEvent } from "react";
import Image, { type ImageLoaderProps, type ImageProps } from "next/image";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import VipAvatarBadge from "@/components/VipAvatarBadge";
import Navbar from "@/components/Navbar";
import AccountLedger from "@/components/AccountLedger";
import RechargePanel from "@/components/RechargePanel";
import { useUser } from "@/contexts/UserContext";
import { toUserFacingErrorMessage } from "@/lib/userFacingError";
import { getProfileSectionFromLegacyTab, getProfileSectionHref } from "@/lib/profileSectionHref";

type ProfileTab = "info" | "security" | "transactions" | "recharge";
const passthroughImageLoader = ({ src }: ImageLoaderProps) => src;

function SafeImage({ alt, ...props }: Omit<ImageProps, "loader">) {
  return (
    <Image {...props} alt={alt} loader={passthroughImageLoader} unoptimized />
  );
}

export default function ProfilePage() {
  const router = useRouter();
  const pathname = usePathname();
  const { user, setUser, isLoading, refreshUser } = useUser();
  const [loading, setLoading] = useState(true);
  const activeTab: ProfileTab = pathname.endsWith("/security")
    ? "security"
    : pathname.endsWith("/transactions")
      ? "transactions"
      : pathname.endsWith("/recharge")
        ? "recharge"
        : "info";
  const [showCopySuccess, setShowCopySuccess] = useState(false);
  // 表单状态
  const [editUsername, setEditUsername] = useState("");
  const [showEditUsername, setShowEditUsername] = useState(false);
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const userId = user?.id;
  const username = user?.username || "";

  // 错误和成功消息
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (pathname !== "/profile") return;
    const legacySection = getProfileSectionFromLegacyTab(params.get("tab"));
    if (legacySection) router.replace(getProfileSectionHref(legacySection));
  }, [pathname, router]);

  useEffect(() => {
    if (user?.isAdmin) {
      router.prefetch("/admin/generations");
    }
  }, [router, user?.isAdmin]);

  // 获取用户信息
  useEffect(() => {
    if (isLoading) return;
    if (!userId) {
      router.push("/login?next=" + encodeURIComponent(pathname || "/profile"));
      return;
    }

    const fetchData = async () => {
      try {
        // 刷新用户信息
        await refreshUser();

        setEditUsername(username);
      } catch (error) {
        console.error("获取用户信息失败:", error);
      } finally {
        setLoading(false);
      }
    };

    void fetchData();
  }, [isLoading, refreshUser, router, userId]);

  const showMessage = (type: "success" | "error", text: string) => {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 3000);
  };

  // 格式化时间
  const formatTime = (time: number | string) => {
    try {
      const date = new Date(typeof time === "number" ? time : time);
      return date.toLocaleString("zh-CN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return String(time);
    }
  };

  const formatUserId = (id?: string | null) => {
    if (!id) return "-";
    if (id.length <= 14) return id;
    return `${id.slice(0, 6)}...${id.slice(-6)}`;
  };

  const copyText = async (value?: string | null) => {
    if (!value) return;

    try {
      await navigator.clipboard.writeText(value);
      setShowCopySuccess(true);
      setTimeout(() => setShowCopySuccess(false), 2000);
    } catch (error) {
      console.error("复制失败:", error);
      showMessage("error", "复制失败，请手动复制");
    }
  };

  // 处理用户名修改
  const handleUpdateUsername = async () => {
    if (!user || !editUsername.trim()) {
      showMessage("error", "用户名不能为空");
      return;
    }

    try {
      const response = await fetch("/api/user/update-username", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          newUsername: editUsername.trim(),
        }),
      });

      const result = await response.json();

      if (result.success) {
        setUser({ ...user!, username: result.data.username });
        showMessage("success", "用户名修改成功");
        setShowEditUsername(false);
      } else {
        showMessage(
          "error",
          toUserFacingErrorMessage(result.message, "修改失败，请稍后重试"),
        );
      }
    } catch {
      showMessage("error", "修改失败，请稍后重试");
    }
  };

  // 处理密码修改
  const handleUpdatePassword = async () => {
    if (newPassword.length < 6) {
      showMessage("error", "新密码至少6位");
      return;
    }

    if (newPassword !== confirmPassword) {
      showMessage("error", "两次密码不一致");
      return;
    }

    try {
      const response = await fetch("/api/user/update-password", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user!.id,
          oldPassword,
          newPassword,
        }),
      });

      const result = await response.json();

      if (result.success) {
        showMessage("success", "密码修改成功");
        setOldPassword("");
        setNewPassword("");
        setConfirmPassword("");
      } else {
        showMessage(
          "error",
          toUserFacingErrorMessage(result.message, "修改失败，请稍后重试"),
        );
      }
    } catch {
      showMessage("error", "修改失败，请稍后重试");
    }
  };

  // 处理头像修改
  const handleAvatarChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const allowedTypes = [
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/gif",
      "image/webp",
    ];
    if (!allowedTypes.includes(file.type)) {
      showMessage("error", "仅支持 JPG、PNG、GIF、WEBP 格式的图片");
      return;
    }

    const maxSize = 5 * 1024 * 1024;
    if (file.size > maxSize) {
      showMessage("error", "图片大小不能超过 5MB");
      return;
    }

    const formData = new FormData();
    formData.append("userId", user!.id);
    formData.append("file", file);

    try {
      const response = await fetch("/api/user/update-avatar", {
        method: "POST",
        credentials: "include",
        body: formData,
      });

      const result = await response.json();

      if (result.success) {
        setUser({ ...user!, avatar: result.data.avatar });
        showMessage("success", "头像修改成功");
      } else {
        showMessage(
          "error",
          toUserFacingErrorMessage(result.message, "修改失败，请稍后重试"),
        );
      }
    } catch {
      showMessage("error", "修改失败，请稍后重试");
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-black">
        <div className="rounded-full border border-violet-300/18 bg-violet-500/[0.08] px-5 py-3 text-sm text-violet-100 shadow-2xl shadow-violet-950/30 backdrop-blur-xl">
          个人中心加载中...
        </div>
      </div>
    );
  }

  if (!user) {
    return null;
  }

  return (
    <div className="zaomeng-page-shell">
      <div className="relative z-10">
        <Navbar />

        <main className="mx-auto max-w-6xl px-4 py-5 sm:px-6 sm:py-8">
          <div className={`mb-5 flex items-end justify-between gap-4 px-1 ${activeTab === "recharge" || activeTab === "transactions" ? "mx-auto max-w-4xl" : ""}`}>
            <div>
              {activeTab !== "recharge" && <p className="text-xs font-medium uppercase tracking-[0.18em] text-white/30">ACCOUNT</p>}
              <h1 className="mt-1 text-2xl font-semibold tracking-tight text-white">
                {activeTab === "info" ? "个人资料" : activeTab === "security" ? "安全中心" : activeTab === "transactions" ? "账户明细" : "充值中心"}
              </h1>
            </div>
          </div>

          {/* 消息提示 */}
          {message && (
            <div
              className={`mb-6 rounded-2xl p-4 backdrop-blur-xl ${message.type === "success" ? "border border-emerald-400/24 bg-emerald-500/12 text-emerald-200" : "border border-rose-400/24 bg-rose-500/12 text-rose-200"}`}
            >
              {message.text}
            </div>
          )}

          {/* 复制成功提示 */}
          {showCopySuccess && (
            <div className="zaomeng-glass-panel fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 rounded-2xl px-6 py-3 text-sm text-white">
              ✓ 编号已复制
            </div>
          )}

          <section className="mx-auto w-full max-w-4xl">

          {activeTab === "info" && (
            <div className="space-y-5">
              <section className="zaomeng-glass-panel overflow-hidden rounded-[1.4rem]">
                <label className="flex cursor-pointer items-center gap-3 px-4 py-3.5 transition hover:bg-white/[0.05]">
                  <div className="relative h-12 w-12 shrink-0">
                    <SafeImage
                      src={user.avatar || "/images/avatar.png"}
                      alt="用户头像"
                      fill
                      sizes="48px"
                      className="rounded-2xl object-cover"
                    />
                    <VipAvatarBadge vipCents={user.vipCents} roundedSquare />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-white">头像</p>
                    <p className="text-xs text-white/34">点击更换头像</p>
                  </div>
                  <span className="text-sm text-white/34">更换</span>
                  <input
                    type="file"
                    className="hidden"
                    accept="image/*"
                    onChange={handleAvatarChange}
                  />
                </label>

                <div className="mx-4 h-px bg-white/10" />

                <div className="px-4 py-3.5">
                  <p className="text-xs text-white/34">用户名</p>
                  {showEditUsername ? (
                    <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                      <input
                        type="text"
                        value={editUsername}
                        onChange={(e) => setEditUsername(e.target.value)}
                        className="zaomeng-input min-w-0 flex-1 rounded-xl px-3 py-2 text-sm"
                      />
                      <Button variant="primary"
                        type="button"
                        onClick={handleUpdateUsername}
                        className="rounded-xl px-4 py-2 text-sm font-medium"
                      >
                        保存
                      </Button>
                      <Button variant="secondary"
                        type="button"
                        onClick={() => {
                          setEditUsername(user.username);
                          setShowEditUsername(false);
                        }}
                        className="rounded-xl px-4 py-2 text-sm"
                      >
                        取消
                      </Button>
                    </div>
                  ) : (
                    <div className="mt-1 flex items-center justify-between gap-3">
                      <p className="min-w-0 truncate text-base text-white">
                        {user.username}
                      </p>
                      <Button
                        type="button"
                        onClick={() => setShowEditUsername(true)}
                        className="text-sm text-cyan-100/72 transition hover:text-cyan-50"
                      >
                        修改
                      </Button>
                    </div>
                  )}
                </div>

                <div className="mx-4 h-px bg-white/10" />
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <span className="text-sm text-white/44">邮箱</span>
                  <span className="min-w-0 truncate text-right text-sm text-white/82">
                    {user.email}
                  </span>
                </div>
                <div className="mx-4 h-px bg-white/10" />
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <span className="text-sm text-white/44">用户 ID</span>
                  <Button
                    type="button"
                    onClick={() => void copyText(user.id)}
                    className="min-w-0 rounded-full border border-white/10 bg-white/[0.045] px-2.5 py-1 text-right font-mono text-xs text-white/62 transition hover:bg-white/[0.08] hover:text-white"
                    title="复制完整用户 ID"
                  >
                    {formatUserId(user.id)}
                  </Button>
                </div>
                <div className="mx-4 h-px bg-white/10" />
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <span className="text-sm text-white/44">注册时间</span>
                  <span className="text-right text-sm text-white/70">
                    {formatTime(user.createTime ?? user.createdAt ?? "")}
                  </span>
                </div>
              </section>

            </div>
          )}

          {activeTab === "security" && (
            <div className="space-y-4">
              <section className="zaomeng-glass-panel overflow-hidden rounded-[1.4rem]">
                <div className="px-4 py-4">
                  <h3 className="text-base font-semibold text-white">
                    修改密码
                  </h3>
                  <p className="mt-1 text-sm text-white/38">
                    新密码至少 6 位，建议不要与邮箱或旧密码相同。
                  </p>
                </div>

                <div className="mx-4 h-px bg-white/10" />

                <label className="block px-4 py-3.5">
                  <span className="block text-sm text-white/44">当前密码</span>
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={oldPassword}
                    onChange={(e) => setOldPassword(e.target.value)}
                    placeholder="请输入当前密码"
                    className="zaomeng-input mt-2 w-full rounded-xl px-3 py-2.5 text-sm"
                  />
                </label>

                <div className="mx-4 h-px bg-white/10" />

                <label className="block px-4 py-3.5">
                  <span className="block text-sm text-white/44">新密码</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="至少 6 位"
                    className="zaomeng-input mt-2 w-full rounded-xl px-3 py-2.5 text-sm"
                  />
                </label>

                <div className="mx-4 h-px bg-white/10" />

                <label className="block px-4 py-3.5">
                  <span className="block text-sm text-white/44">
                    确认新密码
                  </span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="再次输入新密码"
                    className="zaomeng-input mt-2 w-full rounded-xl px-3 py-2.5 text-sm"
                  />
                </label>
              </section>

              <Button variant="primary"
                type="button"
                onClick={handleUpdatePassword}
                className="w-full rounded-[1.15rem] py-3 text-sm font-semibold"
              >
                保存新密码
              </Button>
            </div>
          )}

          {/* 充值中心标签页 */}
          {activeTab === "recharge" && (
            <RechargePanel onRechargeUpdated={refreshUser} />
          )}

          {activeTab === "transactions" && <AccountLedger key={user.id} copy={copyText} />}

          </section>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-6 text-xs text-white/32">
            <Link href="/terms" className="transition hover:text-white/70">
              用户服务协议
            </Link>
            <span>/</span>
            <Link href="/privacy" className="transition hover:text-white/70">
              隐私政策
            </Link>
          </div>
        </main>
      </div>
    </div>
  );
}
