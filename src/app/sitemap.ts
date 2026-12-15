import type { MetadataRoute } from 'next';
import { services, siteOrigin } from '@/lib/publicPages';

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: `${siteOrigin}/market` },
    ...services.map(({ slug }) => ({ url: `${siteOrigin}/services/${slug}` })),
  ];
}
