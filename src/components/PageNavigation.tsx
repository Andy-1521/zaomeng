"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useState, useTransition, type ComponentProps, type ReactNode } from "react";
import { useUser } from "@/contexts/UserContext";
import { startWorkspaceList } from "@/lib/workspaceNavigation";

const Navigate = createContext<((href: string) => void) | null>(null);
const PendingPath = createContext<string | null>(null);

export function PageNavigation({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { workspaceIdentity } = useUser();
  const [pending, startTransition] = useTransition();
  const [target, setTarget] = useState<string | null>(null);
  const navigate = useCallback((href: string) => {
    // Only plain workspace URLs use the default list. Deep links have their own queries.
    // Batch order is a dispatch view. Warm the same route data before opening it.
    const list = href.startsWith('/dispatch?view=mine&batch=1')
      ? '/dispatch'
      : href === '/market' || href === '/home' || href === '/dispatch' ? href : null;
    startWorkspaceList(list === pathname ? null : list, workspaceIdentity);
    setTarget(href);
    startTransition(() => router.push(href));
  }, [router, pathname, workspaceIdentity]);

  return (
    <Navigate.Provider value={navigate}>
      <PendingPath.Provider value={pending ? target : null}>
        {pending && <div role="progressbar" aria-label="正在切换页面" className="zm-page-progress" />}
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
