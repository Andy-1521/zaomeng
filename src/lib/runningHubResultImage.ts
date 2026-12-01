import { request } from 'node:https';
import { isIPv4 } from 'node:net';
import { assertSafeRemoteImageUrl, downloadSafeRemoteImage } from './safeRemoteImage';

const resultHost = 'rh-hk-images-1252422369.cos.ap-hongkong.myqcloud.com';

export function isRunningHubStorageUrl(url: URL) {
  return url.origin === 'https://' + resultHost && !url.username && !url.password;
}

// COS split-horizon DNS returns an internal address on the production server.
// Resolve only this provider hostname publicly, then pin the validated IPv4 to TLS.
export async function readPublicRunningHubImage(url: URL, maxBytes: number, timeoutMs: number) {
  if (!isRunningHubStorageUrl(url)) throw new Error('未知结果图来源');
  const signal = AbortSignal.timeout(timeoutMs);
  const dns = await fetch('https://dns.google/resolve?type=A&name=' + resultHost, { signal, redirect: 'error' });
  if (!dns.ok) throw new Error('结果图域名解析失败');
  const response = await dns.json() as {Status: number; Answer?: {type: number; data: string}[]};
  const ip = response.Answer?.find(record => record.type === 1 && isIPv4(record.data))?.data;
  if (response.Status !== 0 || !ip) throw new Error('缺少结果图公网地址');
  await assertSafeRemoteImageUrl('https://' + ip);
  return new Promise<Buffer>((resolve, reject) => {
    const req = request({hostname: ip, servername: resultHost, agent: false, signal,
      headers: {Host: resultHost}, path: url.pathname + url.search}, res => {
      res.on('error', reject);
      if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('image/')) {
        res.destroy(); reject(new Error('结果图响应无效')); return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) { res.destroy(new Error('结果图过大')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function downloadRunningHubOutput(source: string, maxBytes: number, timeoutMs: number) {
  const url = new URL(source);
  if (isRunningHubStorageUrl(url)) {
    return readPublicRunningHubImage(url, maxBytes, timeoutMs);
  }
  const image = await downloadSafeRemoteImage(source, { maxBytes, timeoutMs });
  return image.buffer;
}
