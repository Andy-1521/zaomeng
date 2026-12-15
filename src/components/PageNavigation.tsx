"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useState, useTransition, type ComponentProps, type ReactNode } from "react";
import { useUser } from "@/contexts/UserContext";
import { startWorkspaceList } from "@/lib/workspaceNavigation";

export const workspaceLogo = Symbol("workspaceLogo");
type Destination = string | typeof workspaceLogo;
const Navigate = createContext<((href: Destination) => void) | null>(null);
const PendingPath = createContext<Destination | null>(null);

export function PageNavigation({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { isLoading, workspaceIdentity } = useUser();
  const [pending, startTransition] = useTransition();
  const [target, setTarget] = useState<Destination>();
  const navigate = useCallback((href: Destination) => {
    setTarget(href);
    if (href === workspaceLogo) return;
    startTransition(() => router.push(href));
  }, [router]);

  // Resolve the logo destination after session verification unless a newer navigation took over.
  useEffect(() => {
    if (target !== workspaceLogo || isLoading) return;
    const href = workspaceIdentity ? "/home" : "/market";
    const frame = requestAnimationFrame(() => {
      if (pathname === href && !pending) {
        setTarget(undefined);
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      startWorkspaceList(pathname === href ? null : href, workspaceIdentity);
      navigate(pathname === href ? window.location.href : href);
    });
    return () => cancelAnimationFrame(frame);
  }, [target, isLoading, workspaceIdentity, navigate, pathname, pending]);

  const busy = pending || target === workspaceLogo;
  return (
    <Navigate.Provider value={navigate}>
      <PendingPath.Provider value={busy && target ? target : null}>
        {busy && <div role="progressbar" aria-label="正在切换页面" className="zm-page-progress" />}
        {children}
      </PendingPath.Provider>
    </Navigate.Provider>
  );
}

export function usePageNavigation() {
  const navigate = useContext(Navigate);
  if (!navigate) throw new Error("PageNavigation provider missing");
  return navigate;
}

export function usePendingPath() {
  return useContext(PendingPath);
}

type PageLinkProps = Omit<ComponentProps<typeof Link>, "href" | "replace" | "scroll" | "as" | "onNavigate"> & {
  href: string;
  onNavigate?: () => void;
};

// Keep a real href for early clicks and new tabs. Only client navigations start a transition.
export function PageLink({ href, onNavigate, ...props }: PageLinkProps) {
  const navigate = usePageNavigation();
  const busy = usePendingPath() === href;
  return <Link {...props} href={href} aria-busy={busy} onNavigate={event => {
    event.preventDefault();
    if (busy) return;
    onNavigate?.();
    navigate(href);
  }} />;
}
