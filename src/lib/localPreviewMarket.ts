import { readFile } from 'fs/promises';
import { join } from 'path';

export type LocalPreviewMarketItem = Record<string, unknown> & {
  psdLayers?: unknown[];
  psdLayerCount?: number;
  id?: string;
  sellerId?: string;
  sellerName?: string | null;
  title?: string;
  status?: string;
  rejectionReason?: string | null;
  createdAt?: string;
  updatedAt?: string | null;
  approvedAt?: string | null;
  buyerId?: string;
  purchasedBy?: string[];
};

export function isLocalPreviewRequestHost(hostname: string) {
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isLocalWorkspace = process.cwd().startsWith('/Users/andy/Documents/zaomeng/');
  return isLocalHost && isLocalWorkspace;
}

export async function readLocalPreviewMarketItems(allowLocalPreview = process.env.NODE_ENV !== 'production') {
  if (!allowLocalPreview) return null;
  try {
    const filePath = join(process.cwd(), '.cache', 'market-preview.json');
    const raw = await readFile(filePath, 'utf8');
    const items = JSON.parse(raw) as unknown;
    return Array.isArray(items) ? items as LocalPreviewMarketItem[] : null;
  } catch {
    return null;
  }
}

export async function countLocalPreviewMarketItemsByStatus(status: string, allowLocalPreview = process.env.NODE_ENV !== 'production') {
  const items = await readLocalPreviewMarketItems(allowLocalPreview);
  if (!items) return null;
  return items.filter((item) => item.status === status).length;
}
