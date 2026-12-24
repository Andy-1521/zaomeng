import { MAX_DISPATCH_SOURCE_BYTES, MAX_DISPATCH_ATTACHMENT_BYTES, DISPATCH_SOURCE_FOLDER, DISPATCH_ATTACHMENT_FOLDER, DISPATCH_COMPARISON_FOLDER, MAX_DISPATCH_COMPARISON_BYTES } from '@/lib/dispatchPublishImages';
import { getDispatchActor } from '@/lib/dispatchActor';
import { canDeliverDispatchOrders } from '@/lib/dispatchPermissions';
import { randomUUID } from 'node:crypto';
import { readDispatchPsd, ReviewInputError } from '@/lib/dispatchReviewFiles';
import { getAliyunOSSDownloadUrl, getAliyunOSSUrl, uploadToAliyunOSS } from '@/lib/aliyunOSS';
import { NextRequest, NextResponse } from 'next/server';
import { DISPATCH_REVISION_PSD_FOLDER, isPsdName, DISPATCH_REVISION_UPLOAD_FOLDER, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE } from '@/lib/dispatchRevision';
import { getCookieUserId } from '@/lib/serverAuth';
import { uploadToCozeStorage } from '@/lib/dualStorage';
import { capturedImageManager, materialFolderManager } from '@/storage/database';
import { normalizeFileExtension, normalizeFolder } from '@/lib/localUploadStorage';
import { isImageValidationError, MAX_UPLOAD_IMAGE_BYTES, validateUploadedImageBuffer } from '@/lib/serverImageValidation';

const folderLimits = new Map([
  [DISPATCH_SOURCE_FOLDER, MAX_DISPATCH_SOURCE_BYTES],
  [DISPATCH_COMPARISON_FOLDER, MAX_DISPATCH_COMPARISON_BYTES],
  [DISPATCH_ATTACHMENT_FOLDER, MAX_DISPATCH_ATTACHMENT_BYTES],
  [DISPATCH_REVISION_UPLOAD_FOLDER, MAX_DISPATCH_REVISION_ATTACHMENT_SIZE],
]);

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '文件上传失败';
}

function getUploadErrorMessage(error: unknown) {
  const message = getErrorMessage(error);

  if (message.includes('UserDisable')) {
    return '对象存储账号或Bucket当前不可用，请联系管理员检查阿里云OSS状态';
  }

  if (message.includes('timeout') || message.includes('Timeout')) {
    return '对象存储响应超时，请稍后重试';
  }

  return message;
}

console.log('[文件上传] 使用阿里云OSS对象存储（1年有效期）');

export async function POST(request: NextRequest) {
  try {
    const userId = getCookieUserId(request);
    if (!userId) {
      return NextResponse.json({ success: false, message: '未登录' }, { status: 401 });
    }

    // 解析FormData
    const formData = await request.formData();
    const file = formData.get('file') as File;
    const requested = formData.get('folder');
    if (requested !== null && typeof requested !== 'string') throw new ReviewInputError('上传目录无效');
    // 交付图仅存私有 OSS，不加入公共本地素材目录白名单。
    const comparison = requested === DISPATCH_COMPARISON_FOLDER;
    const folder = comparison ? requested : normalizeFolder(requested || 'uploads');
    const createMaterial = formData.get('createMaterial') === 'true';
    const materialFolderId = formData.get('materialFolderId') as string | null;
    const originalFileName = (formData.get('originalFileName') as string | null)?.trim();

    // 参数验证
    if (!(file instanceof File)) {
      return NextResponse.json(
        { success: false, message: '缺少文件' },
        { status: 400 }
      );
    }

    if (comparison) {
      const actor = await getDispatchActor(request);
      if (!actor || !canDeliverDispatchOrders(actor)) {
        return NextResponse.json({ success: false, message: '只有画师可以上传交付效果图' }, { status: 403 });
      }
      if (createMaterial) throw new ReviewInputError('交付效果图不能同时加入图库');
    }

    if (folder === DISPATCH_REVISION_PSD_FOLDER) {
      if (createMaterial || !isPsdName(file.name)) throw new ReviewInputError("请选择 PSD 附件");
      const bytes = await readDispatchPsd(file);
      const key = `${folder}/${userId}/${randomUUID()}.psd`;
      await uploadToAliyunOSS(bytes, key, "application/octet-stream", true);
      const url = await getAliyunOSSDownloadUrl(key, file.name, 1800);
      return NextResponse.json({ success: true, data: { key, url, material: null } });
    }

    const maxBytes = folderLimits.get(folder) ?? MAX_UPLOAD_IMAGE_BYTES;
    if (file.size > maxBytes) {
      return NextResponse.json({ success: false, message: `单张图片大小不能超过 ${maxBytes / (1024 * 1024)}MB` }, { status: 400 });
    }

    console.log(`[文件上传] 开始上传: ${file.name}, 大小: ${file.size} bytes`);

    const buffer = Buffer.from(await file.arrayBuffer());
    const imageInfo = await validateUploadedImageBuffer(buffer, { declaredContentType: file.type, maxBytes, dispatchEffect: comparison });

    // 生成文件名
    const timestamp = Date.now();
    const random = Math.floor(Math.random() * 10000);
    const extension = normalizeFileExtension(imageInfo.extension);
    const fileName = `${folder}/${userId}/${comparison ? randomUUID() : `${timestamp}_${random}`}.${extension}`;

    console.log('[文件上传] 开始上传到阿里云OSS:', fileName);
    const storageUrl = comparison
      ? await getAliyunOSSUrl(await uploadToAliyunOSS(buffer, fileName, imageInfo.contentType, true), 1800)
      : await uploadToCozeStorage(buffer, fileName, imageInfo.contentType);
    console.log('[文件上传] 阿里云OSS上传成功:', storageUrl.substring(0, 80) + '...');

    let materialRecord = null;
    if (createMaterial) {
      let targetFolderId: string | null = null;
      if (materialFolderId) {
        const targetFolder = await materialFolderManager.getFolderById(materialFolderId, userId);
        targetFolderId = targetFolder ? targetFolder.id : null;
      }
      materialRecord = await capturedImageManager.createCapturedImage({
        userId,
        imageUrl: storageUrl,
        originalUrl: null,
        pageUrl: null,
        pageTitle: originalFileName || file.name,
        sourceHost: 'local-upload',
        imageType: 'main',
        folderId: targetFolderId,
      });
    }

    return NextResponse.json({
      success: true,
      data: {
        key: fileName,
        url: storageUrl,
        material: materialRecord,
      },
    });

  } catch (error: unknown) {
    if (isImageValidationError(error) || error instanceof ReviewInputError) {
      return NextResponse.json(
        { success: false, message: error.message },
        { status: 400 }
      );
    }

    console.error('[文件上传] 失败:', error);
    return NextResponse.json(
      {
        success: false,
        message: getUploadErrorMessage(error),
      },
      { status: 500 }
    );
  }
}
