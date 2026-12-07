import { marketManager, userManager } from '@/storage/database';
import { readDevPreviewUserById } from './devPreviewUser';
import { readLocalPreviewMarketItems, type LocalPreviewMarketItem } from './localPreviewMarket';

export async function findMarketPreviewItem(id: string, viewerId: string | null, localPreview: boolean) {
  try {
    const item = await marketManager.getItemById(id, viewerId);
    return { item, local: false };
  } catch (error) {
    if (!localPreview) throw error;
    const items = await readLocalPreviewMarketItems(true);
    if (!items) throw error;
    const entry = items.find((i) => i.id === id);
    const purchased = !!viewerId && (entry?.buyerId === viewerId || entry?.purchasedBy?.includes(viewerId));
    const item: LocalPreviewMarketItem | null = entry ? { ...entry, purchased } : null;
    return { item, local: true };
  }
}

export async function isMarketPreviewAdmin(userId: string, local: boolean) {
  const user = local ? await readDevPreviewUserById(userId, true) : await userManager.getUserById(userId);
  return Boolean(user?.isAdmin);
}
