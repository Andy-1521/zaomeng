import sharp from 'sharp';
import { downloadSafeRemoteImage } from '@/lib/safeRemoteImage';
import { uploadToCozeStorage } from '@/lib/dualStorage';

const IMAGE_DOWNLOAD_TIMEOUT_MS = 30000;
const IMAGE_DOWNLOAD_MAX_BYTES = 30 * 1024 * 1024;
const IMAGE_RESULT_DOWNLOAD_MAX_BYTES = 80 * 1024 * 1024;
const IMAGE_EDIT_TIMEOUT_MS = 300000;
const RUNNINGHUB_QUERY_URL = 'https://www.runninghub.ai/openapi/v2/query';
const RUNNINGHUB_CHECK_INTERVAL_MS = 5000;
const RUNNINGHUB_QUERY_RETRY_DELAY_MS = 3000;
const RUNNINGHUB_RESULT_DOWNLOAD_RETRY_DELAY_MS = 5000;

type ImageEditFormParams = {
  prompt: string;
  size?: string;
  aspectRatio?: string;
  quality?: string;
  maskImageBase64?: string;
  maskImageBuffer?: Buffer;
  timeoutMs?: number;
  runningHubRoute?: 'default' | 'color-extraction-fidelity' | 'color-extraction-pro';
  resolution?: '1k' | '2k' | '4k';
};

type ImageEditParams = ImageEditFormParams & {
  imageUrl: string;
  localMaterialOrigin?: string | null;
};

type PreparedImageEditParams = ImageEditFormParams;

type RunningHubImageEditRoute = {
  model: string;
  url: string;
};

type ImageEditMeta = {
  model: string;
  baseUrl: string;
  targetName: 'runninghub-primary';
};

type RunningHubImageToImageResponse = {
  taskId?: string;
  status?: string;
  errorCode?: string;
  errorMessage?: string;
  results?: unknown;
  failedReason?: unknown;
};

function getImageRoute(params: ImageEditFormParams): RunningHubImageEditRoute {
  let model = 'rhart-image-n-g31-flash-official';
  let operation = 'image-to-image';
  if (params.runningHubRoute === 'color-extraction-pro') {
    model = 'rhart-image-n-pro-official';
    operation = 'edit';
  } else if (params.runningHubRoute === 'color-extraction-fidelity' || params.maskImageBuffer || params.maskImageBase64) {
    model = 'rhart-image-g-2.5-official-token/sunburst';
    operation = 'edit';
  }
  return { model, url: `https://www.runninghub.ai/openapi/v2/${model}/${operation}` };
}

export class ImageEditTimeoutError extends Error {
  readonly code = 'IMAGE_EDIT_TIMEOUT';

  constructor(message: string) {
    super(message);
    this.name = 'ImageEditTimeoutError';
  }
}

function isTimeoutLikeMessage(message: string) {
  return /timeout|ETIMEDOUT|AbortError|超时/i.test(message);
}

export function isImageEditTimeoutError(error: unknown) {
  return error instanceof ImageEditTimeoutError
    || (error instanceof Error && isTimeoutLikeMessage(error.message));
}

async function fetchImageBuffer(imageUrl: string, maxBytes = IMAGE_DOWNLOAD_MAX_BYTES, localMaterialOrigin?: string | null): Promise<Buffer> {
  const image = await downloadSafeRemoteImage(imageUrl, {
    timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
    maxBytes,
    allowLocalMaterialFile: true,
    localMaterialOrigin,
  });
  return image.buffer;
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '未知错误';
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRunningHubApiKey() {
  return process.env.RUNNINGHUB_API_KEY || '';
}

function isTransientRunningHubError(error: unknown) {
  if (!(error instanceof Error)) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|timeout|AbortError|502|503|504/i.test(error.message);
}

function inferRunningHubAspectRatio(params: ImageEditFormParams) {
  if (params.aspectRatio && params.aspectRatio !== 'auto') {
    return params.aspectRatio;
  }

  if (params.size) {
    const match = params.size.match(/^(\d+)x(\d+)$/);
    if (match) {
      const width = Number(match[1]);
      const height = Number(match[2]);
      if (width > 0 && height > 0) {
        const ratio = width / height;
        if (Math.abs(ratio - 1) < 0.08) return '1:1';
        if (ratio > 1.65) return '16:9';
        if (ratio > 1.25) return '4:3';
        if (ratio < 0.62) return '9:16';
        if (ratio < 0.82) return '3:4';
      }
    }
  }

  return '1:1';
}

function inferRunningHubResolution(params: ImageEditFormParams) {
  if (!params.size) return '1k';
  const match = params.size.match(/^(\d+)x(\d+)$/);
  if (!match) return '1k';
  const longEdge = Math.max(Number(match[1]), Number(match[2]));
  if (longEdge >= 1800) return '2k';
  return '1k';
}

function extractRunningHubResultUrls(value: unknown): string[] {
  if (!value) return [];
  if (typeof value === 'string') {
    return value.startsWith('http://') || value.startsWith('https://') ? [value] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap(extractRunningHubResultUrls);
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return [
      ...extractRunningHubResultUrls(record.url),
      ...extractRunningHubResultUrls(record.imageUrl),
      ...extractRunningHubResultUrls(record.image_url),
      ...extractRunningHubResultUrls(record.resultUrl),
      ...extractRunningHubResultUrls(record.results),
      ...extractRunningHubResultUrls(record.data),
    ];
  }
  return [];
}

async function createRunningHubImageToImageTask(
  params: ImageEditFormParams,
  imageUrl: string,
  route: RunningHubImageEditRoute,
) {
  const apiKey = getRunningHubApiKey();
  if (!apiKey) {
    throw new Error('缺少 RUNNINGHUB_API_KEY');
  }

  let maskUrl: string | undefined;
  if (params.maskImageBuffer || params.maskImageBase64) {
    let transparentMask: Buffer;
    if (params.maskImageBuffer) {
      // Brush masks mark editable pixels white. The edit endpoint expects transparent pixels there.
      const { data: alpha, info } = await sharp(params.maskImageBuffer)
        .flatten({ background: 'black' }).greyscale().negate().raw().toBuffer({ resolveWithObject: true });
      transparentMask = await sharp({ create: { width: info.width, height: info.height, channels: 3, background: 'black' } })
        .joinChannel(alpha, { raw: { width: info.width, height: info.height, channels: 1 } }).png().toBuffer();
    } else {
      // The outpaint canvas already has transparent margins and an opaque center.
      transparentMask = Buffer.from(params.maskImageBase64!.replace(/^data:image\/png;base64,/, ''), 'base64');
    }
    maskUrl = await uploadToCozeStorage(transparentMask, `runninghub/inputs/${crypto.randomUUID()}-mask.png`, 'image/png');
  }

  const response = await fetch(route.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      imageUrls: [imageUrl],
      prompt: params.prompt,
      aspectRatio: inferRunningHubAspectRatio(params),
      resolution: params.resolution ?? inferRunningHubResolution(params),
      ...(route.model.endsWith('/sunburst') ? { quality: params.quality || 'high', outputFormat: 'PNG', maskUrl } : {}),
    }),
  });

  const text = await response.text();
  let data: RunningHubImageToImageResponse;
  try {
    data = JSON.parse(text) as RunningHubImageToImageResponse;
  } catch {
    throw new Error(`RunningHub图像通道返回格式异常: ${text.slice(0, 200)}`);
  }

  if (!response.ok || data.errorCode) {
    throw new Error(`RunningHub图像通道创建失败: ${data.errorMessage || data.errorCode || text.slice(0, 200)}`);
  }

  if (!data.taskId) {
    throw new Error('RunningHub图像通道未返回任务ID');
  }

  return data.taskId;
}

async function queryRunningHubTask(taskId: string) {
  let response: Response;
  try {
    response = await fetch(RUNNINGHUB_QUERY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${getRunningHubApiKey()}`,
      },
      body: JSON.stringify({ taskId }),
    });
  } catch (error) {
    if (isTransientRunningHubError(error)) {
      return {
        status: 'PENDING',
        errorMessage: getErrorMessage(error),
        results: [],
      };
    }
    throw error;
  }

  const text = await response.text();
  let data: RunningHubImageToImageResponse;
  try {
    data = JSON.parse(text) as RunningHubImageToImageResponse;
  } catch {
    throw new Error(`RunningHub图像通道查询返回格式异常: ${text.slice(0, 200)}`);
  }

  if (!response.ok || data.errorCode) {
    return {
      status: 'FAILED',
      errorMessage: data.errorMessage || data.errorCode || text.slice(0, 200),
      results: [],
    };
  }

  return {
    status: data.status || '',
    errorMessage: data.errorMessage || '',
    results: data.results || [],
  };
}

async function fetchRunningHubResultBuffer(resultUrl: string, deadlineAt: number) {
  let lastError: unknown = null;
  let attempt = 0;

  while (Date.now() < deadlineAt) {
    attempt += 1;
    try {
      // RunningHub's own COS bucket resolves to an internal storage endpoint in Hong Kong.
      const origin = new URL(resultUrl);
      if (origin.origin === 'https://rh-hk-images-1252422369.cos.ap-hongkong.myqcloud.com' && !origin.username && !origin.password) {
        const image = await downloadSafeRemoteImage(resultUrl, {
          timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
          maxBytes: IMAGE_RESULT_DOWNLOAD_MAX_BYTES,
          maxRedirects: 0,
          skipPrivateNetworkCheck: true,
        });
        return image.buffer;
      }
      return await fetchImageBuffer(resultUrl, IMAGE_RESULT_DOWNLOAD_MAX_BYTES);
    } catch (error) {
      lastError = error;
      if (!isTransientRunningHubError(error)) {
        break;
      }
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      console.warn(`[RunningHub图像通道] 结果图下载失败，准备重试第 ${attempt + 1} 次: ${getErrorMessage(error)}`);
      await sleep(Math.min(RUNNINGHUB_RESULT_DOWNLOAD_RETRY_DELAY_MS, remainingMs));
    }
  }

  throw lastError instanceof Error ? lastError : new ImageEditTimeoutError('RunningHub图像通道结果图下载超时');
}

async function runRunningHubRouteFromUrl(
  params: ImageEditFormParams,
  imageUrl: string,
  route: RunningHubImageEditRoute,
  deadlineAt: number,
): Promise<Buffer> {
  const taskId = await createRunningHubImageToImageTask(params, imageUrl, route);
  console.warn(`[RunningHub图像通道] ${route.model} 图像编辑任务已创建: ${taskId}`);

  while (Date.now() < deadlineAt) {
    const task = await queryRunningHubTask(taskId);
    if (task.status === 'SUCCESS') {
      const [resultUrl] = extractRunningHubResultUrls(task.results);
      if (!resultUrl) {
        throw new Error('RunningHub图像通道成功但未返回图片URL');
      }
      return fetchRunningHubResultBuffer(resultUrl, deadlineAt);
    }

    if (task.status === 'FAILED') {
      throw new Error(`RunningHub图像通道 ${route.model} 任务失败: ${task.errorMessage || '未知错误'}`);
    }

    await sleep(task.errorMessage ? RUNNINGHUB_QUERY_RETRY_DELAY_MS : RUNNINGHUB_CHECK_INTERVAL_MS);
  }

  throw new ImageEditTimeoutError(`RunningHub图像通道 ${route.model} 超时`);
}

export async function runRunningHubImageEditWithMetaFromUrl(params: ImageEditParams): Promise<{ buffer: Buffer; meta: ImageEditMeta }> {
  const route = getImageRoute(params);
  const deadline = Date.now() + (params.timeoutMs ?? IMAGE_EDIT_TIMEOUT_MS);
  const buffer = await runRunningHubRouteFromUrl(params, params.imageUrl, route, deadline);
  return { buffer, meta: { model: route.model, baseUrl: route.url, targetName: 'runninghub-primary' } };
}

export async function runRunningHubImageEditFromUrl(params: ImageEditParams): Promise<Buffer> {
  return (await runRunningHubImageEditWithMetaFromUrl(params)).buffer;
}

export async function runRunningHubImageEditWithMetaFromPreparedBuffer(params: PreparedImageEditParams, normalizedBuffer: Buffer) {
  const imageUrl = await uploadToCozeStorage(normalizedBuffer, `runninghub/inputs/${crypto.randomUUID()}.png`, 'image/png');
  return runRunningHubImageEditWithMetaFromUrl({ ...params, imageUrl });
}
