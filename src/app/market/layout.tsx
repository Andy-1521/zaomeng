import { publicMetadata } from '@/lib/publicPages';

export const metadata = publicMetadata(
  '/market',
  '造梦AI - 手机壳以图搜图、彩绘提取与分层 PSD 素材',
  '在造梦AI图市上传手机壳商品图，查找相似图案和分层 PSD 素材。找不到合适的现成素材时，可用 AI 提取壳背彩绘，或提交人工临摹需求。',
);

export default function MarketLayout({ children }: { children: React.ReactNode }) {
  return children;
}
