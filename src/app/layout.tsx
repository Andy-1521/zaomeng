import type { Metadata } from "next";
import "./globals.css";
import { GlobalEventHandler } from "@/components/GlobalEventHandler";
import { triggerInitialization } from "@/lib/app-init";
import { DispatchChatUnreadProvider } from "@/lib/useDispatchChatUnread";
import { UserProvider } from "@/contexts/UserContext";
import { PageNavigation } from "@/components/PageNavigation";

// 触发应用初始化（在应用启动时自动执行）
triggerInitialization();

export const metadata: Metadata = {
  title: "造梦AI",
  description: "造梦AI提供手机壳图案搜索、彩绘提取、人工临摹和分层 PSD 素材。",
  robots: { index: false, follow: true },
  verification: process.env.BAIDU_SITE_VERIFICATION
    ? { other: { 'baidu-site-verification': process.env.BAIDU_SITE_VERIFICATION } }
    : undefined,
  icons: {
    icon: "/assets/32.png",
    apple: { url: "/assets/zaomeng-180.png", sizes: "180x180", type: "image/png" },
  },
  appleWebApp: { capable: true, title: "造梦AI" },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">
        <UserProvider>
          <GlobalEventHandler />
          <PageNavigation>
            <DispatchChatUnreadProvider>{children}</DispatchChatUnreadProvider>
          </PageNavigation>
        </UserProvider>
      </body>
    </html>
  );
}
