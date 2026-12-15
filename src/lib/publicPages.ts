export const siteOrigin = 'https://zaomengai.icu';

export const services = [
  { slug: 'extraction', name: '手机壳彩绘提取' },
  { slug: 'tracing', name: '手机壳图案人工临摹' },
  { slug: 'psd', name: '手机壳分层 PSD 素材' },
] as const;

export function publicMetadata(path: string, title: string, description: string) {
  return {
    title, description,
    alternates: { canonical: siteOrigin + path },
    robots: { index: true, follow: true },
  };
}
