import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { rename, writeFile } from 'fs/promises';
import { join } from 'path';
import { marketManager, transactionManager, userManager } from '@/storage/database';
import { MarketApprovalConflict } from '@/storage/database/marketManager';
import { defaultMarketPriceCents } from '@/lib/diamondWallet';
import { marketListingView } from '@/lib/marketListingView';
import { getCookieUserId } from '@/lib/serverAuth';
import { uploadToCozeStorage } from '@/lib/dualStorage';
import { getAliyunOSSThumbnailUrlFromUrl } from '@/lib/aliyunOSS';
import { inspectMarketPsd, inspectMarketPsdFromUrl } from '@/lib/marketPsd';
import { normalizeFileExtension } from '@/lib/localUploadStorage';
import { isImageValidationError, validateUploadedImageBuffer } from '@/lib/serverImageValidation';
import { readDevPreviewUserById } from '@/lib/devPreviewUser';
import { readLocalPreviewMarketItems, type LocalPreviewMarketItem } from '@/lib/localPreviewMarket';

const MAX_PSD_UPLOAD_BYTES = 120 * 1024 * 1024;



function isLocalPreviewRequest(request: NextRequest) {
  const hostname = request.nextUrl.hostname;
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isLocalWorkspace = process.cwd().startsWith('/Users/andy/Documents/zaomeng/');
  return isLocalHost && isLocalWorkspace;
}

let previewWriteQueue = Promise.resolve();

function updatePreviewItem(
  id: string,
  update: (item?: LocalPreviewMarketItem) => LocalPreviewMarketItem | NextResponse,
) {
  const operation = previewWriteQueue.then(async () => {
    const items = await readLocalPreviewMarketItems(true);
    if (!items) throw new Error('本地预览数据不可用');
    const index = items.findIndex(item => item.id === id);
    const next = update(items[index]);
    if (next instanceof NextResponse) return next;
    if (index < 0) items.unshift(next);
    else items[index] = next;
    const path = join(process.cwd(), '.cache', 'market-preview.json');
    const temp = path + '.' + randomUUID() + '.tmp';
    await writeFile(temp, JSON.stringify(items, null, 2), 'utf8');
    await rename(temp, path);
    return next;
  });
  previewWriteQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

async function loadLocalPreviewMarketItems(
  options: { keyword?: string; mode?: string; userId?: string | null },
  allowLocalPreview = process.env.NODE_ENV !== 'production',
) {
  const items = await readLocalPreviewMarketItems(allowLocalPreview);
  if (!items) return null;

  const mode = options.mode || 'approved';
  const userId = options.userId || '';
  let filteredItems = items;

  if (mode === 'mine') {
    filteredItems = filteredItems.filter((item) => item.sellerId === userId && item.status !== 'archived');
  } else if (mode === 'pending') {
    filteredItems = filteredItems.filter((item) => item.status === 'pending');
  } else if (mode === 'purchased') {
    filteredItems = filteredItems.filter((item) => {
      const purchasedBy = Array.isArray(item.purchasedBy) ? item.purchasedBy : [];
      return item.buyerId === userId || purchasedBy.includes(userId);
    });
  } else {
    filteredItems = filteredItems.filter((item) => item.status === 'approved');
  }

  const normalizedKeyword = (options.keyword || '').trim().toLowerCase();
  if (!normalizedKeyword) return filteredItems;

  return filteredItems.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const record = item as Record<string, unknown>;
    return [record.title, record.category, record.description, ...(Array.isArray(record.tags) ? record.tags : [])]
      .filter((value): value is string => typeof value === 'string')
      .some((value) => value.toLowerCase().includes(normalizedKeyword));
  });
}

function buildLocalPreviewItem(data: {
  sellerId: string;
  sourceOrderNumber: string | null;
  sourceImageUrl: string;
  previewImageUrl: string;
  thumbnailUrl: string | null;
  title: string;
  description: string;
  category: string;
  tags: string[];
  pricePoints: number;
  priceCents: number | null;
  psdUrl: string | null;
  psdFileName: string | null;
  psdFileSize: number | null;
  psdLayerCount: number;
  psdLayers: unknown[];
}) {
  const createdAt = new Date().toISOString();
  return {
    id: `preview-custom-${randomUUID()}`,
    sellerId: data.sellerId,
    sellerName: '本地预览',
    sourceOrderNumber: data.sourceOrderNumber,
    sourceImageUrl: data.sourceImageUrl,
    previewImageUrl: data.previewImageUrl,
    thumbnailUrl: data.thumbnailUrl,
    title: data.title,
    description: data.description,
    category: data.category,
    tags: data.tags,
    pricePoints: data.pricePoints,
    priceCents: data.priceCents,
    platformFeeRate: 20,
    status: 'pending',
    licenseType: 'standard',
    allowCommercialUse: true,
    psdUrl: data.psdUrl,
    psdFileName: data.psdFileName,
    psdFileSize: data.psdFileSize,
    psdLayerCount: data.psdLayerCount,
    psdLayers: data.psdLayers,
    rejectionReason: null,
    approvedAt: null,
    createdAt,
    updatedAt: createdAt,
    purchased: false,
  };
}

async function uploadDirectMarketImage(imageFile: FormDataEntryValue | null, userId: string) {
  if (!(imageFile instanceof File) || imageFile.size <= 0) {
    return null;
  }

  const buffer = Buffer.from(await imageFile.arrayBuffer());
  const imageInfo = await validateUploadedImageBuffer(buffer, {
    declaredContentType: imageFile.type,
  });
  const extension = normalizeFileExtension(imageInfo.extension);
  const safeName = imageFile.name.replace(/[^\w.-]+/g, '-').replace(/\.+$/, '') || 'listing';
  const fileName = `market/custom/${userId}/${Date.now()}-${Math.floor(Math.random() * 10000)}-${safeName}.${extension}`;
  const url = await uploadToCozeStorage(buffer, fileName, imageInfo.contentType);

  return { url, imageInfo };
}

function parseTags(value: FormDataEntryValue | null) {
  if (typeof value !== 'string') return [];
  return value
    .split(/[，,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 12);
}


function extractImageUrls(value: unknown): string[] {
  if (!value) return [];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      return extractImageUrls(JSON.parse(trimmed));
    } catch {
      return trimmed.startsWith('http://') || trimmed.startsWith('https://') ? [trimmed] : [];
    }
  }
  if (Array.isArray(value)) return value.flatMap(extractImageUrls);
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return [
      ...extractImageUrls(record.imageUrl),
      ...extractImageUrls(record.image_url),
      ...extractImageUrls(record.result_image_url),
      ...extractImageUrls(record.url),
    ];
  }
  return [];
}

function getString(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

function getPositiveInteger(value: string, fallback: number, min: number, max: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export async function GET(request: NextRequest) {
  const userId = getCookieUserId(request);
  const view = (item: Record<string, unknown>) => marketListingView(item, userId);
  const mode = request.nextUrl.searchParams.get('mode') || 'approved';
  const keyword = request.nextUrl.searchParams.get('keyword') || '';
  const selection = request.nextUrl.searchParams.get('purchase');
  const purchase = userId && (mode === 'approved' || mode === 'market') && (selection === 'bought' || selection === 'unbought') ? selection : undefined;

  const params = request.nextUrl.searchParams;
  const page = getPositiveInteger(params.get('page') || '1', 1, 1, Math.floor(Number.MAX_SAFE_INTEGER / 60));
  const pageSize = getPositiveInteger(params.get('pageSize') || '36', 36, 1, 60);
  const id = params.get('id');
  const selectedStatus = params.get('status') || '';
  const status = mode === 'mine' && ['approved','pending','rejected','delisted'].includes(selectedStatus) ? selectedStatus : undefined;

  if (mode === 'mine' || mode === 'purchased' || mode === 'pending') {
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }
  }

  try {
    if (mode === 'pending' && userId) {
      const admin = await userManager.getUserById(userId);
      if (!admin?.isAdmin) {
        return NextResponse.json({ success: false, message: '无管理员权限' }, { status: 403 });
      }
    }

    const result = await marketManager.listingPage(userId, { mode, keyword, page, pageSize, status, purchase, ids: id ? [id] : undefined });
    return NextResponse.json({ success: true, data: result.items.map(view), page, pageSize, total: result.total,
      statusCounts: mode === 'mine' ? result.statusCounts : undefined });
  } catch (error) {
    const allowLocalPreview = isLocalPreviewRequest(request);
    const previewMode = mode === 'market' ? 'approved' : mode;

    if (previewMode === 'pending') {
      const previewUser = userId ? await readDevPreviewUserById(userId, allowLocalPreview) : null;
      if (!previewUser?.isAdmin) {
        return NextResponse.json({ success: false, message: '无管理员权限' }, { status: 403 });
      }
    }

    const previewItems = await loadLocalPreviewMarketItems(
      { keyword, mode: previewMode, userId },
      allowLocalPreview,
    );
    if (previewItems) {
      console.warn('[图市] 本地数据库不可用，使用 .cache/market-preview.json 预览数据:', error);
      const listings = previewItems.map(item => {
        const buyers = new Set([item.buyerId, ...(item.purchasedBy ?? [])].filter(Boolean));
        return view({ ...item, purchased: Boolean(userId && buyers.has(userId)), purchaseCount: mode === 'mine' ? buyers.size : undefined });
      });
      const matches = purchase === 'bought' ? listings.filter(item => item.purchased)
        : purchase === 'unbought' ? listings.filter(item => !item.purchased && !item.isMine) : listings;
      const statusCounts: Record<string, number> = { all: matches.length };
      for (const item of matches) {
        const key = String(item.status);
        statusCounts[key] = (statusCounts[key] || 0) + 1;
      }
      const filtered = matches.filter(item => (!status || item.status === status) && (!id || item.id === id));
      const start = (page - 1) * pageSize;
      return NextResponse.json({ success: true, data: filtered.slice(start, start + pageSize), page, pageSize,
        total: filtered.length, statusCounts: mode === 'mine' ? statusCounts : undefined, preview: true });
    }
    throw error;
  }
}

export async function POST(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    const formData = await request.formData();
    const sourceOrderNumber = getString(formData, 'sourceOrderNumber');
    let sourceImageUrl = getString(formData, 'sourceImageUrl');
    const title = getString(formData, 'title').slice(0, 120);
    const description = getString(formData, 'description').slice(0, 1000);
    const category = getString(formData, 'category') || '手机壳图案';
    const tags = parseTags(formData.get('tags'));
    const rawPrice = formData.get('priceCents');
    const legacyPoints = getString(formData, 'pricePoints');
    const priceCents = rawPrice !== null ? Number(rawPrice) : legacyPoints ? null : defaultMarketPriceCents;
    if (priceCents !== null && (!Number.isSafeInteger(priceCents) || priceCents < 1 || priceCents > 999900)) {
      return NextResponse.json({ message: '请输入 0.01 至 9999 钻的售价' }, { status: 400 });
    }
    const pricePoints = priceCents !== null ? 0 : getPositiveInteger(legacyPoints, defaultMarketPriceCents * 40 / 100, 1, 9999);
    const psdMode = getString(formData, 'psdMode') || 'none';
    const directImageFile = formData.get('imageFile');
    const isDirectUpload = directImageFile instanceof File && directImageFile.size > 0;

    if (!title) {
      return NextResponse.json({ success: false, message: '请填写素材标题' }, { status: 400 });
    }

    let orderPsdUrl = '';

    if (isDirectUpload) {
      const uploadedImage = await uploadDirectMarketImage(directImageFile, userId);
      if (!uploadedImage?.url) {
        return NextResponse.json({ success: false, message: '请上传要上架的图片' }, { status: 400 });
      }
      sourceImageUrl = uploadedImage.url;
    } else {
      if (!sourceOrderNumber) {
        return NextResponse.json({ success: false, message: '请上传图片，或从成功订单结果中发起上架' }, { status: 400 });
      }
      if (!sourceImageUrl.startsWith('http')) {
        return NextResponse.json({ success: false, message: '缺少可上架的结果图' }, { status: 400 });
      }

      const order = await transactionManager.getTransactionByOrderNumber(sourceOrderNumber);
      if (!order || order.userId !== userId || order.status !== '成功') {
        return NextResponse.json({ success: false, message: '订单不可上架或无权访问' }, { status: 403 });
      }
      const resultImages = extractImageUrls(order.resultData);
      if (!resultImages.includes(sourceImageUrl)) {
        return NextResponse.json({ success: false, message: '该图片不属于当前订单结果' }, { status: 400 });
      }
      orderPsdUrl = order.psdUrl || '';
    }

    let psdUrl = !isDirectUpload && psdMode === 'order' ? orderPsdUrl : '';
    let psdFileName = !isDirectUpload && psdMode === 'order' && orderPsdUrl ? `${sourceOrderNumber || 'order'}.psd` : '';
    let psdFileSize: number | undefined;
    let psdLayerCount = 0;
    let psdLayers: unknown[] = [];

    if (!isDirectUpload && psdMode === 'order' && orderPsdUrl) {
      try {
        const inspected = await inspectMarketPsdFromUrl(orderPsdUrl, {
          keyPrefix: `market/psd/${userId}/${Date.now()}-${Math.floor(Math.random() * 10000)}/layers`,
        });
        psdLayerCount = inspected.layerCount;
        psdLayers = inspected.layers;
      } catch (error) {
        console.warn('[图市] 订单PSD解析失败，继续上架:', error);
      }
    }

    const psdFile = formData.get('psdFile');
    if (psdMode === 'upload' && psdFile instanceof File) {
      if (!psdFile.name.toLowerCase().endsWith('.psd')) {
        return NextResponse.json({ success: false, message: '只支持上传 PSD 文件' }, { status: 400 });
      }
      if (psdFile.size <= 0 || psdFile.size > MAX_PSD_UPLOAD_BYTES) {
        return NextResponse.json({ success: false, message: 'PSD 文件需小于 120MB' }, { status: 400 });
      }

      const buffer = Buffer.from(await psdFile.arrayBuffer());
      const itemPrefix = `market/psd/${userId}/${Date.now()}-${Math.floor(Math.random() * 10000)}`;
      psdUrl = await uploadToCozeStorage(buffer, `${itemPrefix}/${psdFile.name.replace(/[^\w.-]+/g, '-')}`, 'application/octet-stream');
      psdFileName = psdFile.name;
      psdFileSize = psdFile.size;

      try {
        const inspected = await inspectMarketPsd(buffer, { keyPrefix: `${itemPrefix}/layers` });
        psdLayerCount = inspected.layerCount;
        psdLayers = inspected.layers;
      } catch (error) {
        console.warn('[图市] PSD解析失败，继续上架:', error);
      }
    }

    const thumbnailUrl = await getAliyunOSSThumbnailUrlFromUrl(sourceImageUrl, 256).catch(() => null);
    const itemInput = {
      sellerId: userId,
      sourceOrderNumber: sourceOrderNumber || null,
      sourceImageUrl,
      previewImageUrl: sourceImageUrl,
      thumbnailUrl: thumbnailUrl || null,
      title,
      description,
      category,
      tags,
      pricePoints, priceCents,
      status: 'pending' as const,
      licenseType: 'standard',
      allowCommercialUse: true,
      psdUrl: psdUrl || null,
      psdFileName: psdFileName || null,
      psdFileSize: psdFileSize ?? null,
      psdLayerCount,
      psdLayers,
    };

    try {
      const item = await marketManager.createItem(itemInput);
      return NextResponse.json({ success: true, message: '已提交审核，通过后会展示到图市', data: marketListingView(item, userId) });
    } catch (error) {
      if (!isLocalPreviewRequest(request)) throw error;
      const previewItem = buildLocalPreviewItem({
        sellerId: itemInput.sellerId,
        sourceOrderNumber: itemInput.sourceOrderNumber,
        sourceImageUrl: itemInput.sourceImageUrl,
        previewImageUrl: itemInput.previewImageUrl,
        thumbnailUrl: itemInput.thumbnailUrl,
        title: itemInput.title,
        description: itemInput.description,
        category: itemInput.category,
        tags: itemInput.tags,
        pricePoints: itemInput.pricePoints,
        priceCents: itemInput.priceCents,
        psdUrl: itemInput.psdUrl,
        psdFileName: itemInput.psdFileName,
        psdFileSize: itemInput.psdFileSize,
        psdLayerCount: itemInput.psdLayerCount,
        psdLayers: itemInput.psdLayers,
      });
      await updatePreviewItem(previewItem.id, () => previewItem);
      console.warn('[图市] 本地数据库不可用，已写入 .cache/market-preview.json 预览上架:', error);
      return NextResponse.json({ success: true, message: '本地预览已提交审核', data: marketListingView(previewItem, userId), preview: true });
    }
  } catch (error) {
    if (isImageValidationError(error)) {
      return NextResponse.json({ success: false, message: error.message }, { status: 400 });
    }
    console.error('[图市] 上架失败:', error);
    return NextResponse.json({ success: false, message: error instanceof Error ? error.message : '上架失败，请稍后重试' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const userId = getCookieUserId(request);
  if (!userId) {
    return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
  }

  const body = await request.json() as { id?: string; status?: 'approved' | 'rejected' | 'delisted'; rejectionReason?: string };
  if (!body.id || !body.status) {
    return NextResponse.json({ success: false, message: '缺少审核参数' }, { status: 400 });
  }

  if (!['approved', 'rejected', 'delisted'].includes(body.status)) {
    return NextResponse.json({ success: false, message: '不支持的素材状态' }, { status: 400 });
  }

  let isAdmin = false;
  try {
    const admin = await userManager.getUserById(userId);
    isAdmin = Boolean(admin?.isAdmin);
  } catch (error) {
    const previewUser = await readDevPreviewUserById(userId, isLocalPreviewRequest(request));
    if (previewUser) {
      console.warn('[图市] 本地数据库不可用，使用 .cache/material-preview.json 身份预览:', error);
      isAdmin = Boolean(previewUser.isAdmin);
    } else {
      throw error;
    }
  }

  if (!isAdmin && body.status !== 'delisted') {
    return NextResponse.json({ success: false, message: '无管理员权限' }, { status: 403 });
  }

  try {
    const existingItem = await marketManager.getItemById(body.id, userId);
    if (!existingItem || existingItem.status === 'archived') {
      return NextResponse.json({ success: false, message: '素材不存在' }, { status: 404 });
    }
    if (!isAdmin && existingItem.sellerId !== userId) {
      return NextResponse.json({ success: false, message: '只能下架自己上架的素材' }, { status: 403 });
    }

    const item = await marketManager.reviewItem(body.id, body.status, body.rejectionReason);
    if (!item) return NextResponse.json({ success: false, message: '素材不存在' }, { status: 404 });
    return NextResponse.json({ success: true, data: marketListingView(item, userId) });
  } catch (error) {
    if (error instanceof MarketApprovalConflict)
      return NextResponse.json({ success: false, message: error.message }, { status: 409 });
    if (!isLocalPreviewRequest(request)) throw error;
    const updatedItem = await updatePreviewItem(body.id, (item) => {
      if (!item || item.status === 'archived') {
        return NextResponse.json({ success: false, message: '素材不存在' }, { status: 404 });
      }
      if (!isAdmin && item.sellerId !== userId) {
        return NextResponse.json({ success: false, message: '只能下架自己上架的素材' }, { status: 403 });
      }
      const now = new Date().toISOString();
      return {
        ...item, status: body.status,
        rejectionReason: body.status === 'rejected' ? body.rejectionReason || '未通过审核' : null,
        approvedAt: body.status === 'approved' ? now : null, updatedAt: now,
      };
    });
    if (updatedItem instanceof NextResponse) return updatedItem;
    return NextResponse.json({ success: true, data: marketListingView(updatedItem, userId), preview: true });
  }
}

function deleteResponse(item: { sellerId?: string; status?: string } | null | undefined, userId: string) {
  if (!item) return NextResponse.json({ success: false, message: '素材不存在' }, { status: 404 });
  if (item.sellerId !== userId) return NextResponse.json({ success: false, message: '只能删除自己上架的素材' }, { status: 403 });
  if (item.status === 'archived') return NextResponse.json({ success: true });
  if (item.status !== 'delisted') return NextResponse.json({ success: false, message: '请先下架素材，再删除' }, { status: 409 });
  return null;
}

export async function DELETE(request: NextRequest) {
  const userId = getCookieUserId(request);
  if (!userId) return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (typeof body?.id !== 'string' || !body.id.trim() || body.confirmDelete !== true) {
    return NextResponse.json({ success: false, message: '请选择素材并确认删除' }, { status: 400 });
  }
  try {
    if (await marketManager.archiveDelistedItem(body.id, userId)) return NextResponse.json({ success: true });
    const item = await marketManager.getItemById(body.id, userId);
    return deleteResponse(item, userId) ?? NextResponse.json({ success: false, message: '素材状态已更新，请刷新后重试' }, { status: 409 });
  } catch (error) {
    if (isLocalPreviewRequest(request)) {
      const result = await updatePreviewItem(body.id, item => deleteResponse(item, userId) ?? {
        ...item, status: 'archived', updatedAt: new Date().toISOString(),
      });
      if (result instanceof NextResponse) return result;
      return NextResponse.json({ success: true, preview: true });
    }
    console.error('[图市] 删除上架素材失败:', error);
    return NextResponse.json({ success: false, message: '删除失败，请稍后重试' }, { status: 500 });
  }
}
