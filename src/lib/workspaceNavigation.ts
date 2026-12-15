import type { WorkspaceIdentity } from '@/contexts/UserContext';
import { dispatchPageSize } from './dispatchOrderGroup';
import { dispatchLandingView, canReviewDispatchOrders, getHallStatus } from './dispatchPermissions';

export const marketPageSize = 36;
export const galleryFirstPageSize = 20;
export type WorkspacePath = '/home' | '/market' | '/dispatch';

function firstList(path: WorkspacePath, user: WorkspaceIdentity) {
  if (path === '/market') return `/api/market/listings?mode=approved&page=1&pageSize=${marketPageSize}`;
  if (path === '/home') return `/api/plugin/captured-images?limit=${galleryFirstPageSize}&offset=0&scope=all&date=all&timezoneOffset=${new Date().getTimezoneOffset()}`;
  const view = dispatchLandingView(user);
  const filter = view === 'hall' ? 'status=' + getHallStatus(canReviewDispatchOrders(user), null) : 'group=all';
  return `/api/dispatch/orders?view=${view}&${filter}&page=1&pageSize=${dispatchPageSize}`;
}

// Only an actual navigation starts a read. Its destination consumes it once, within this user session.
const pending = new WeakMap<WorkspaceIdentity, { url: string; controller: AbortController; response: Promise<Response> }>();

export function startWorkspaceList(path: WorkspacePath | null, user: WorkspaceIdentity | null) {
  if (!user) return;
  const previous = pending.get(user);
  if (!path) {
    previous?.controller.abort();
    pending.delete(user);
    return;
  }
  const url = firstList(path, user);
  if (previous?.url === url) return;
  previous?.controller.abort();
  const controller = new AbortController();
  const response = fetch(url, {credentials:'include', signal:controller.signal});
  const entry = {url, controller, response};
  pending.set(user, entry);
  const discard = () => {
    if (pending.get(user) === entry) {
      pending.delete(user);
      controller.abort();
    }
  };
  void response.catch(discard);
  setTimeout(discard, 5000);
}

export function fetchWorkspaceList(url: string, user: WorkspaceIdentity | null, signal?: AbortSignal) {
  const entry = user && pending.get(user);
  if (!user || !entry || entry.url !== url) return fetch(url, {credentials:'include', signal});
  pending.delete(user);
  if (signal?.aborted) entry.controller.abort();
  else signal?.addEventListener('abort', () => entry.controller.abort(), {once:true});
  return entry.response;
}
