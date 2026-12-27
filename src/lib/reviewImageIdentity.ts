// A new OSS signature does not change the file. Keep version, processing and
// disposition parameters: an original, thumbnail and download are distinct.
export function reviewImageIdentity(url: string) {
  if (!url.includes('Signature=') || !url.includes('Expires=')) return url;
  let file: URL;
  try { file = new URL(url, 'https://local.invalid'); } catch { return url; }
  for (const key of ['Expires', 'Signature', 'OSSAccessKeyId']) file.searchParams.delete(key);
  return file.href;
}
