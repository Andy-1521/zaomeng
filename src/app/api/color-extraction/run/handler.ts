import sharp from 'sharp';
import { after, NextRequest, NextResponse } from 'next/server';
import { userManager, transactionManager } from '@/storage/database';
import { uploadFromUrlToCozeStorage, uploadToCozeStorage } from '@/lib/dualStorage';
import { isImageEditTimeoutError, runRunningHubImageEditWithMetaFromUrl } from '@/lib/psydoImageEdits';
import { getColorExtractionPoints, getGeneratePsdPoints, type ExtractionTier } from '@/lib/pricing';
import { tryCreateAndUploadResultThumbnailFromUrl } from '@/lib/resultThumbnail';
import { getCookieUserId, isBodyUserMismatch } from '@/lib/serverAuth';
import { readDevPreviewUser } from '@/lib/devPreviewUser';

const PSD_POINTS = getGeneratePsdPoints();
const COLOR_EXTRACTION_IMAGE_EDIT_TIMEOUT_MS = 600000;

type ExtractionTaskResult = {
  success: boolean;
  resultUrl?: string;
  errorMsg?: string;
  isTimeout?: boolean;
};

type RequestParamsRecord = Record<string, unknown> & {
  actualExtractionMode?: string;
  psdGenerationStatus?: 'processing' | 'success' | 'failed' | 'pending';
  psdPoints?: number;
  psdPointsCharged?: boolean;
};

type ColorExtractionJob = {
  userId: string;
  imageUrl: string;
  finalOrderId: string;
  chargedRemainingPoints: number;
  tier: ExtractionTier;
  localMaterialOrigin: string;
};

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '工作流异常';
}

function getUserFacingExtractionMessage(error: unknown) {
  if (isDatabaseUnavailable(error)) {
    return '订单/积分服务暂时不可用，请稍后重试';
  }

  if (isImageEditTimeoutError(error)) {
    return '处理时间较长，请稍后重试';
  }

  return '暂时未能完成处理，请稍后重试';
}

function isDatabaseUnavailable(error: unknown) {
  const message = [
    error instanceof Error ? error.message : '',
    error instanceof Error && error.cause instanceof Error ? error.cause.message : '',
  ].join(' ');
  return (
    message.includes('ECONNREFUSED') ||
    message.includes('ETIMEDOUT') ||
    message.includes('connect ') ||
    message.includes('数据库')
  );
}

function isLocalPreviewRequest(request: NextRequest) {
  const hostname = request.nextUrl.hostname;
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isLocalWorkspace = process.cwd().startsWith('/Users/andy/Documents/zaomeng/');
  return isLocalHost && isLocalWorkspace;
}

async function getColorExtractionUser(userId: string, request: NextRequest) {
  try {
    const user = await userManager.getUserById(userId);
    return user ? { points: user.points || 0, preview: false } : null;
  } catch (error) {
    const previewUser = await readDevPreviewUser(isLocalPreviewRequest(request));
    if (isDatabaseUnavailable(error) && previewUser?.id === userId) {
      console.warn('[彩绘提取] 本地数据库不可用，使用 .cache/material-preview.json 预览用户继续测试:', error);
      return { points: previewUser.points, preview: true };
    }
    throw error;
  }
}

function isTimeoutLikeError(error: unknown) {
  return isImageEditTimeoutError(error)
    || (error instanceof Error && (error.message?.includes('超时') || error.name === 'AbortError'));
}

const COLOR_EXTRACTION_PROMPT = `请把输入照片中的手机壳背板印刷图案提取成独立、完整、正视的二维印刷稿。

只保留手机壳背面实际印刷的图案本身，包括图案原有的底色、底纹、文字、线条、颜色、材质效果和装饰。保留每个元素的原始内容、数量、方向、相对位置、比例、大小和间距，不重新设计、不美化、不添加、不删减、不移动、不重复任何图案元素。只校正拍摄透视，不旋转或重新编排图案。

最终画面必须是平面印刷图稿本身，图稿铺满画布并完整呈现原印刷区域。禁止保留或生成手机、手机壳外形、镜头、摄像头模组、镜头孔、开孔、边框、手、阴影、倒影或商品拍摄背景。不要输出手机壳模型、产品效果图或带有手机壳轮廓的画面。

如果镜头、摄像头模组或开孔遮住了印刷图案，只在被遮挡区域内根据紧邻边缘可见的颜色、轮廓、线条和重复纹理做最小幅度的连续补齐，使图案自然接续。不得把镜头、孔洞或其轮廓画进结果，也不得把遮挡区域扩大。无法确定的细节按周边纹理保守延续，不能凭空增加新元素。遮挡以外所有可见图案严格照原图保留。

只输出一张干净的平面印刷图稿，不输出说明、边框、手机壳或拍摄环境。`;

async function submitExtractionTask(imageUrl: string, tier: ExtractionTier, localMaterialOrigin?: string): Promise<{ success: boolean; resultUrl?: string; errorMsg?: string; isTimeout?: boolean }> {
  console.log(`[RunningHub彩绘提取] ========== 开始彩绘提取 ==========`);
  console.log(`[RunningHub彩绘提取] 图片URL: ${imageUrl.substring(0, 80)}...`);

  try {
    const editResult = await runRunningHubImageEditWithMetaFromUrl({
      imageUrl,
      prompt: COLOR_EXTRACTION_PROMPT,
      size: '1024x1792',
      quality: 'high',
      timeoutMs: COLOR_EXTRACTION_IMAGE_EDIT_TIMEOUT_MS,
      aspectRatio: '9:16',
      resolution: tier === 'pro' ? '2k' : '1k',
      runningHubRoute: tier === 'pro' ? 'color-extraction-pro' : 'color-extraction-fidelity',
      localMaterialOrigin,
    });
    const resultBuffer = await sharp(editResult.buffer).png().toBuffer();

    const fileName = `color-extraction/results/${Date.now()}-${Math.floor(Math.random() * 10000)}.png`;
    const persistedUrl = await uploadToCozeStorage(resultBuffer, fileName, 'image/png');

    console.log(`[RunningHub彩绘提取] ========== 彩绘提取成功 ==========`);
    console.log(`[RunningHub彩绘提取] 实际模型: ${editResult.meta.model}`);
    console.log(`[RunningHub彩绘提取] 提取图片URL: ${persistedUrl.substring(0, 80)}...`);
    return {
      success: true,
      resultUrl: persistedUrl,
    };
  } catch (error: unknown) {
    console.error(`[RunningHub彩绘提取] ========== 彩绘提取失败 ==========`);
    console.error(`[RunningHub彩绘提取] 错误:`, error instanceof Error ? error.message : error);

    // 检测是否为超时错误
    const isTimeout = isTimeoutLikeError(error);

    return {
      success: false,
      errorMsg: getUserFacingExtractionMessage(error),
      isTimeout,
    };
  }
}

/**
 * 提取彩绘（使用 RunningHub 图生图 API）
 * @param imageUrl 图片URL
 * @returns 提取结果
 */
async function extractColorExtraction(imageUrl: string, tier: ExtractionTier, localMaterialOrigin?: string): Promise<{ success: boolean; resultUrl?: string; errorMsg?: string; isTimeout?: boolean }> {
  console.log(`[彩绘提取] ========== 开始彩绘提取（RunningHub 图生图 API） ==========`);

  try {
    const result = await submitExtractionTask(imageUrl, tier, localMaterialOrigin);

    if (result.success) {
      console.log(`[彩绘提取] ========== 彩绘提取成功 ==========`);
      return {
        success: true,
        resultUrl: result.resultUrl,
      };
    } else {
      console.error(`[彩绘提取] ========== 彩绘提取失败 ==========`);
      console.error(`[彩绘提取] 错误: ${result.errorMsg}`);
      console.error(`[彩绘提取] isTimeout: ${result.isTimeout}`);
      return {
        success: false,
        errorMsg: result.errorMsg,
        isTimeout: result.isTimeout, // 传递超时标志
      };
    }
  } catch (error: unknown) {
    console.error(`[彩绘提取] ========== 彩绘提取异常 ==========`);
    console.error(`[彩绘提取] 异常:`, getErrorMessage(error));

    // 检测是否为超时错误
    const isTimeout = isTimeoutLikeError(error);

    return {
      success: false,
      errorMsg: getUserFacingExtractionMessage(error),
      isTimeout,
    };
  }
}

async function persistExternalResultImage(
  sourceUrl: string,
  relativeFilePath: string
): Promise<string> {
  return uploadFromUrlToCozeStorage(sourceUrl, relativeFilePath, 'image/png');
}

async function processColorExtractionJob(params: ColorExtractionJob) {
  const workflowStartTime = Date.now();
  const {
    userId,
    imageUrl,
    finalOrderId,
    chargedRemainingPoints,
    localMaterialOrigin,
    tier,
  } = params;
  const requiredPoints = getColorExtractionPoints(tier);
  let shouldRefund = true;

  try {
    console.log(`[彩绘提取2工作流] ========== 开始彩绘提取工作流（RunningHub 图生图彩绘提取API，PSD手动生成） ==========`);

    const actualExtractionMode = 'full';
    const extractionResult: ExtractionTaskResult = await extractColorExtraction(imageUrl, tier, localMaterialOrigin);

    console.log(`[彩绘提取2工作流] ========== 提取函数返回结果 ==========`);
    console.log(`[彩绘提取2工作流] success: ${extractionResult.success}`);

    let extractionImageUrl = '';
    let errorMsg = '';
    let success = false;
    let isTimeout = false;

    if (extractionResult.success) {
      success = true;
      extractionImageUrl = extractionResult.resultUrl || '';
      console.log(`[彩绘提取2工作流] 全屏图模式成功:`);
      console.log(`[彩绘提取2工作流] resultUrl: ${extractionImageUrl.substring(0, 80)}...`);

      if (!extractionImageUrl) {
        throw new Error('彩绘提取未返回完整结果图');
      }

      console.log('[彩绘提取2工作流] 步骤1.5: 持久化生成的图片');
      const fileName = `color-extraction/${finalOrderId}-result.png`;
      extractionImageUrl = await persistExternalResultImage(extractionImageUrl, fileName);
      console.log(`[彩绘提取2工作流] 提取图片已持久化: ${extractionImageUrl.substring(0, 80)}...`);

    } else {
      errorMsg = extractionResult.errorMsg || '暂时未能完成处理，请稍后重试';
      isTimeout = extractionResult.isTimeout || false;
      success = false;
    }

    console.log(`[彩绘提取2工作流] errorMsg: ${errorMsg || 'none'}`);
    console.log(`[彩绘提取2工作流] 已用时间: ${((Date.now() - workflowStartTime) / 1000 / 60).toFixed(1)}分钟`);

    if (success && extractionImageUrl) {
      console.log(`[彩绘提取2工作流] ========== 彩绘提取API成功 ==========`);
      console.log(`[彩绘提取2工作流] 提取图片URL: ${extractionImageUrl.substring(0, 80)}...`);

      const currentTransaction = await transactionManager.getTransactionByOrderNumber(finalOrderId);
      if (currentTransaction) {
        let requestParams: RequestParamsRecord = {};
        try {
          requestParams = JSON.parse(currentTransaction.requestParams || '{}') as RequestParamsRecord;
        } catch {
          console.warn('[彩绘提取2工作流] 解析requestParams失败，使用空对象');
        }
        requestParams.actualExtractionMode = actualExtractionMode;
        requestParams.psdPoints = PSD_POINTS;
        requestParams.psdGenerationStatus = 'pending';
        requestParams.psdPointsCharged = false;
        requestParams.thumbnailUrl = await tryCreateAndUploadResultThumbnailFromUrl(
          extractionImageUrl,
          `thumbnails/color-extraction/${finalOrderId}.webp`,
          '彩绘提取2工作流',
          { localMaterialOrigin },
        );

        await transactionManager.updateTransaction(finalOrderId, {
          status: '成功',
          resultData: extractionImageUrl,
          uploadedImage: imageUrl,
          requestParams: JSON.stringify(requestParams),
          remainingPoints: chargedRemainingPoints,
          points: requiredPoints,
          actualPoints: requiredPoints,
        });
      } else {
        await transactionManager.updateTransaction(finalOrderId, {
          status: '成功',
          resultData: extractionImageUrl,
          uploadedImage: imageUrl,
          remainingPoints: chargedRemainingPoints,
          points: requiredPoints,
          actualPoints: requiredPoints,
        });
      }

      shouldRefund = false;
      console.log(`[彩绘提取2工作流] ========== 订单 ${finalOrderId} 提取完成（PSD待手动生成） ==========`);
      return;
    }

    const status = isTimeout ? '超时' : '失败';
    console.error(`[彩绘提取2工作流] ========== 彩绘提取API${status} ==========`);
    console.error(`[彩绘提取2工作流] 错误:`, errorMsg);

    let refundedPoints: number | undefined;
    if (shouldRefund) {
      try {
        const refundedUser = await userManager.addPointsAtomically(userId, requiredPoints);
        refundedPoints = refundedUser?.points;
        shouldRefund = false;
      } catch (refundError) {
        console.error('[彩绘提取2工作流] 失败退款异常:', refundError);
      }
    }

    await transactionManager.updateTransaction(finalOrderId, {
      status,
      resultData: JSON.stringify({ error: errorMsg }),
      remainingPoints: refundedPoints,
      actualPoints: 0,
    });
  } catch (error: unknown) {
    console.error('[彩绘提取2工作流] ========== 后台工作流异常 ==========');
    console.error('[彩绘提取2工作流] 异常:', error);

    let refundedPoints: number | undefined;
    if (shouldRefund) {
      try {
        const refundedUser = await userManager.addPointsAtomically(userId, requiredPoints);
        refundedPoints = refundedUser?.points;
        shouldRefund = false;
      } catch (refundError) {
        console.error('[彩绘提取2工作流] 异常退款失败:', refundError);
      }
    }

    await transactionManager.updateTransaction(finalOrderId, {
      status: isTimeoutLikeError(error) ? '超时' : '失败',
      resultData: JSON.stringify({
        error: getUserFacingExtractionMessage(error),
      }),
      remainingPoints: refundedPoints,
      actualPoints: 0,
    });
  }
}

// 主API处理逻辑
export async function POST(request: NextRequest) {
  const workflowStartTime = Date.now();
  let userId = '';
  let currentPoints = 0;
  let requiredPoints = getColorExtractionPoints();
  let finalOrderId = '';
  let colorExtractionPointsCharged = false;
  let chargedRemainingPoints = 0;
  let localPreviewMode = false;

  console.log('[彩绘提取2工作流] ========== 彩绘提取2工作流开始 ==========');
  console.log('[彩绘提取2工作流] 时间:', new Date(workflowStartTime).toISOString());

  try {
    const requestBody = await request.json();
    const { userId: requestUserId, imageUrl, orderId } = requestBody;
    const cookieUserId = getCookieUserId(request);

    if (!cookieUserId) {
      return NextResponse.json(
        { success: false, message: '未登录' },
        { status: 401 }
      );
    }

    if (isBodyUserMismatch(requestUserId, cookieUserId)) {
      return NextResponse.json(
        { success: false, message: '无权使用其他用户积分' },
        { status: 403 }
      );
    }

    console.log(`[彩绘提取2工作流] ========== 接收到请求 ==========`);
    console.log(`[彩绘提取2工作流] userId: ${requestUserId}`);
    console.log(`[彩绘提取2工作流] orderId: ${orderId}`);
    console.log(`[彩绘提取2工作流] extractionMode: full`);
    console.log(`[彩绘提取2工作流] ========== 请求参数解析完成 ==========`);

    if (!imageUrl) {
      console.error('[彩绘提取2工作流] 参数验证失败:', { hasImageUrl: !!imageUrl });
      return NextResponse.json(
        { success: false, message: '缺少必要参数' },
        { status: 400 }
      );
    }

    console.log(`[彩绘提取2工作流] imageUrl: ${imageUrl.substring(0, 80)}...`);

    if (!imageUrl.startsWith('http://') && !imageUrl.startsWith('https://')) {
      return NextResponse.json(
        { success: false, message: '图片URL格式不正确，必须为HTTP/HTTPS地址' },
        { status: 400 }
      );
    }

    const tier = requestBody.tier === undefined ? 'standard' : requestBody.tier;
    if (tier !== 'standard' && tier !== 'pro') {
      return NextResponse.json({ success: false, message: '彩绘提取版本无效' }, { status: 400 });
    }
    requiredPoints = getColorExtractionPoints(tier);
    userId = cookieUserId;

    const finalPrompt = COLOR_EXTRACTION_PROMPT;

    const user = await getColorExtractionUser(userId, request);

    if (!user) {
      console.error(`[彩绘提取2工作流] 用户不存在，userId: ${userId}`);
      return NextResponse.json(
        { success: false, message: '用户不存在' },
        { status: 404 }
      );
    }

    currentPoints = user.points || 0;
    localPreviewMode = user.preview;

    if (currentPoints < requiredPoints) {
      return NextResponse.json(
        {
          success: false,
          message: '积分不足',
          debug: {
            currentPoints,
            requiredPoints: requiredPoints,
          },
        },
        { status: 400 }
      );
    }

    finalOrderId = orderId || `ORD${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    console.log(`[彩绘提取2工作流] 开始处理订单: ${finalOrderId}`);
    console.log(`[彩绘提取2工作流] 用户: ${userId}, 积分: ${currentPoints}`);
    console.log(`[彩绘提取2工作流] 图片URL: ${imageUrl.substring(0, 80)}...`);

    if (localPreviewMode) {
      chargedRemainingPoints = Math.max(0, currentPoints - requiredPoints);
      console.log(`[彩绘提取2工作流] 本地预览模式：跳过数据库订单和真实扣积分，直接执行模型验收`);
      const extractionResult = await extractColorExtraction(imageUrl, tier, request.nextUrl.origin);
      if (!extractionResult.success || !extractionResult.resultUrl) {
        return NextResponse.json(
          {
            success: false,
            message: extractionResult.errorMsg || '彩绘提取失败，请重试',
            preview: true,
            data: { orderId: finalOrderId, remainingPoints: currentPoints },
          },
          { status: extractionResult.isTimeout ? 504 : 500 }
        );
      }

      return NextResponse.json({
        success: true,
        message: '彩绘提取完成（本地预览模式）',
        preview: true,
        data: {
          orderId: finalOrderId,
          imageUrl: extractionResult.resultUrl,
          remainingPoints: chargedRemainingPoints,
        },
      });
    }

    await transactionManager.createTransaction({
      userId: userId,
      orderNumber: finalOrderId,
      toolPage: '彩绘提取',
      description: tier === 'pro' ? '手机壳彩绘提取 Pro' : '手机壳彩绘提取',
      prompt: finalPrompt,
      points: requiredPoints,
      remainingPoints: currentPoints,
      resultData: null,
      uploadedImage: imageUrl,
      requestParams: JSON.stringify({
        imageUrl: imageUrl,
        tier,
        extractionMode: 'full',
        actualExtractionMode: 'pending', // 后续更新
        psdPoints: PSD_POINTS,
        psdGenerationStatus: 'pending',
        psdPointsCharged: false,
        workflow: '彩绘提取工作流（RunningHub 图生图 API，PSD需手动生成）',
      }),
      status: '处理中',
    });

    console.log(`[彩绘提取2工作流] 订单记录已创建`);

    const chargedUser = await userManager.deductPointsAtomically(userId, requiredPoints);
    if (!chargedUser) {
      await transactionManager.updateTransaction(finalOrderId, {
        status: '失败',
        resultData: JSON.stringify({ error: '积分不足' }),
        actualPoints: 0,
      });
      return NextResponse.json(
        { success: false, message: `积分不足，当前积分：${currentPoints}，需要：${requiredPoints}` },
        { status: 400 }
      );
    }

    colorExtractionPointsCharged = true;
    chargedRemainingPoints = chargedUser.points;
    await transactionManager.updateTransaction(finalOrderId, {
      actualPoints: requiredPoints,
      remainingPoints: chargedRemainingPoints,
    });
    console.log(`[彩绘提取2工作流] 用户积分已预扣: ${currentPoints} -> ${chargedRemainingPoints}`);

    after(async () => {
      await processColorExtractionJob({
        userId,
        imageUrl,
        finalOrderId,
        chargedRemainingPoints,
        tier,
        localMaterialOrigin: request.nextUrl.origin,
      });
    });

    colorExtractionPointsCharged = false;
    return NextResponse.json({
      success: true,
      message: '彩绘提取任务已提交',
      data: {
        orderId: finalOrderId,
        remainingPoints: chargedRemainingPoints,
      },
    });

  } catch (error: unknown) {
    console.error('[彩绘提取2工作流] ========== 工作流异常 ==========');
    console.error('[彩绘提取2工作流] 异常:', error);

    let refundedPoints: number | undefined;
    if (finalOrderId && colorExtractionPointsCharged && !localPreviewMode) {
      try {
        const refundedUser = await userManager.addPointsAtomically(userId, requiredPoints);
        refundedPoints = refundedUser?.points;
        colorExtractionPointsCharged = false;
      } catch (refundError) {
        console.error('[彩绘提取2工作流] 异常退款失败:', refundError);
      }
    }

    if (finalOrderId && !localPreviewMode) {
      await transactionManager.updateTransaction(finalOrderId, {
        status: '失败',
        resultData: JSON.stringify({
          error: getUserFacingExtractionMessage(error),
        }),
        remainingPoints: refundedPoints,
        actualPoints: 0, // 异常失败时不扣积分
      });
    }

    return NextResponse.json(
        {
          success: false,
          message: getUserFacingExtractionMessage(error),
          debug: {
            error: getUserFacingExtractionMessage(error),
          },
        },
      { status: isTimeoutLikeError(error) ? 504 : 500 }
    );
  }
}
