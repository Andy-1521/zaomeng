import type { MetadataRoute } from 'next';
import { siteOrigin } from '@/lib/publicPages';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/', disallow: ['/api/', '/admin/', '/test-psd', '/test-new-psd'] },
    sitemap: `${siteOrigin}/sitemap.xml`,
  };
}
