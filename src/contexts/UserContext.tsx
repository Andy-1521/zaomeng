'use client';

import { createContext, startTransition, useContext, useState, useEffect, useCallback, useMemo, useRef, ReactNode } from 'react';
import { useRouter } from 'next/navigation';

export interface User {
  id: string;
  username: string;
  email?: string;
  phone?: string;
  avatar?: string;
  points: number;
  ordinaryCents?: number;
  inviteCode?: string | null;
  vipCents?: number;
  isAdmin?: boolean;
  isReviewer?: boolean;
  isDesigner?: boolean;
  createTime?: number;
  createdAt?: string;
}

export type WorkspaceIdentity = Pick<User, 'id' | 'isAdmin' | 'isDesigner' | 'isReviewer'>;

interface UserContextType {
  user: User | null;
  workspaceIdentity: WorkspaceIdentity | null;
  isLoading: boolean;
  setUser: (user: User | null) => void;
  updatePoints: (delta: number) => void;
  setPoints: (absolutePoints: number) => void;
  refreshUser: (options?: { onEntry?: boolean }) => Promise<void>;
  logout: () => Promise<{ pushStopped: boolean }>;
}

const UserContext = createContext<UserContextType | undefined>(undefined);

async function stopLocalDispatchPush() {
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (registration?.active?.scriptURL !== new URL('/dispatch-push.js', location.origin).href) return false;
    const subscription = await registration.pushManager.getSubscription();
    return !subscription || await subscription.unsubscribe();
  } catch { return false; }
}

async function parseJsonApiResponse<T>(response: Response): Promise<T | null> {
  const text = await response.text().catch(() => '');
  if (!text.trim()) return null;

  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function writeCachedUser(nextUser: User | null) {
  try {
    if (nextUser) localStorage.setItem('user', JSON.stringify(nextUser));
    else localStorage.removeItem('user');
  } catch {
    // A disabled or full display cache must not invalidate a verified session.
  }
}

async function fetchCurrentUser() {
  const response = await fetch('/api/user/profile', {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
  });
  const data = await parseJsonApiResponse<{ success?: boolean; data?: User }>(response);

  return {
    response,
    user: response.ok && data?.success ? data.data || null : null,
  };
}

export function UserProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [user, setUserState] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  // Keep in-flight navigation scoped to this provider and role, independent of balance updates.
  const { id, isAdmin, isDesigner, isReviewer } = user ?? {};
  const workspaceIdentity = useMemo(() => id ? { id, isAdmin, isDesigner, isReviewer } : null,
    [id, isAdmin, isDesigner, isReviewer]);
  const lastProfileRead = useRef(0);
  // Login, logout and newer reads supersede any outstanding profile response.
  const profileRequest = useRef<{ pending: boolean } | null>(null);

  // 初始化必须以服务端签名 Cookie 为准；localStorage 只做展示缓存，不能作为登录凭据。
  useEffect(() => {
    const request = { pending: true };
    profileRequest.current = request;

    const validateStoredSession = async () => {
      try {
        const { user: verifiedUser } = await fetchCurrentUser();
        if (request !== profileRequest.current) return;

        if (verifiedUser?.id) {
          lastProfileRead.current = Date.now();
          setUserState(verifiedUser);
          writeCachedUser(verifiedUser);
        } else {
          setUserState(null);
          writeCachedUser(null);
        }
      } catch (error) {
        if (request !== profileRequest.current) return;
        console.error('[UserContext] 校验登录态失败:', error);
        setUserState(null);
        writeCachedUser(null);
      } finally {
        request.pending = false;
        if (request === profileRequest.current) setIsLoading(false);
      }
    };

    void validateStoredSession();

    return () => {
      profileRequest.current = null;
    };
  }, []);

  // 监听 taskEventHandler 发出的积分变更事件
  useEffect(() => {
    const handlePointsChanged = (e: Event) => {
      const { points } = (e as CustomEvent).detail;
      if (typeof points === 'number') {
        setUserState(prev => {
          if (!prev) return prev;
          const updated = { ...prev, points };
          writeCachedUser(updated);
          return updated;
        });
      }
    };
    window.addEventListener('userPointsChanged', handlePointsChanged);
    return () => window.removeEventListener('userPointsChanged', handlePointsChanged);
  }, []);

  const setUser = useCallback((newUser: User | null) => {
    profileRequest.current = null;
    lastProfileRead.current = 0;
    setUserState(newUser);
    setIsLoading(false);
    writeCachedUser(newUser);
  }, []);

  const updatePoints = useCallback((delta: number) => {
    setUserState(prev => {
      if (!prev) return prev;
      const updated = { ...prev, points: (prev.points || 0) + delta };
      writeCachedUser(updated);
      return updated;
    });
  }, []);

  const setPoints = useCallback((absolutePoints: number) => {
    setUserState(prev => {
      if (!prev) return prev;
      const updated = { ...prev, points: absolutePoints };
      writeCachedUser(updated);
      return updated;
    });
  }, []);

  const refreshUser = useCallback(async (options?: { onEntry?: boolean }) => {
    // A route can mount just after the provider verifies the session. Explicit refreshes always run.
    if (options?.onEntry && (profileRequest.current?.pending || Date.now() - lastProfileRead.current < 1000)) return;
    const request = { pending: true };
    profileRequest.current = request;

    try {
      const { response, user: refreshedUser } = await fetchCurrentUser();
      if (request !== profileRequest.current) return;
      if (refreshedUser?.id) {
        lastProfileRead.current = Date.now();
        setUserState(prev => {
          if (request !== profileRequest.current) return prev;
          const updated = prev?.id === refreshedUser.id ? { ...prev, ...refreshedUser } : refreshedUser;
          const hasChanged = !prev ||
            updated.id !== prev.id ||
            updated.username !== prev.username ||
            updated.email !== prev.email ||
            updated.phone !== prev.phone ||
            updated.avatar !== prev.avatar ||
            updated.inviteCode !== prev.inviteCode ||
            updated.createTime !== prev.createTime || updated.createdAt !== prev.createdAt ||
            updated.points !== prev.points ||
            updated.ordinaryCents !== prev.ordinaryCents || updated.vipCents !== prev.vipCents ||
            updated.isAdmin !== prev.isAdmin ||
            updated.isDesigner !== prev.isDesigner ||
            updated.isReviewer !== prev.isReviewer;

          if (!hasChanged) return prev;

          writeCachedUser(updated);
          return updated;
        });
        return;
      }

      if (response.status === 401 || response.status === 403 || response.status === 404) {
        lastProfileRead.current = 0;
        setUserState(null);
        writeCachedUser(null);
      }
    } catch (error) {
      if (request === profileRequest.current) console.error('[UserContext] 刷新用户信息失败:', error);
    } finally {
      request.pending = false;
      if (request === profileRequest.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!user?.id) return;
    const refreshOnFocus = () => { void refreshUser(); };
    window.addEventListener('focus', refreshOnFocus);
    return () => window.removeEventListener('focus', refreshOnFocus);
  }, [user?.id, refreshUser]);

  const logout = useCallback(async () => {
    const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    const result = await parseJsonApiResponse<{ success?: boolean }>(response);
    if (!response.ok || !result?.success) throw new Error('退出登录失败');
    // Commit both changes together so a protected page cannot redirect the guest to login first.
    startTransition(() => {
      setUser(null);
      router.replace('/market');
    });
    const unconfirmed = response.headers.get('X-Dispatch-Push-Detach') === 'unconfirmed';
    return { pushStopped: !unconfirmed || await stopLocalDispatchPush() };
  }, [router, setUser]);

  return (
    <UserContext.Provider value={{ user, workspaceIdentity, isLoading, setUser, updatePoints, setPoints, refreshUser, logout }}>
      {children}
    </UserContext.Provider>
  );
}

export function useUser() {
  const context = useContext(UserContext);
  if (context === undefined) {
    throw new Error('useUser must be used within a UserProvider');
  }
  return context;
}

// Revalidate once per client navigation while preserving the provider's first login check.
export function useUserOnPageEntry() {
  const context = useUser();
  const { refreshUser } = context;
  const needsRefresh = useRef(Boolean(context.user?.id));
  useEffect(() => {
    if (!needsRefresh.current) return;
    needsRefresh.current = false;
    void refreshUser({ onEntry: true });
  }, [refreshUser]);
  return context;
}
