import type { MetadataRoute } from 'next';
import { DISPATCH_HALL_HREF } from '@/lib/dispatchView';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/dispatch',
    name: '造梦AI',
    short_name: '造梦AI',
    lang: 'zh-CN',
    start_url: DISPATCH_HALL_HREF,
    scope: '/',
    display: 'standalone',
    background_color: '#121214',
    theme_color: '#121214',
    icons: [192, 512].map(size => ({
      src: `/assets/zaomeng-${size}.png`, sizes: `${size}x${size}`, type: 'image/png',
    })),
  };
}
