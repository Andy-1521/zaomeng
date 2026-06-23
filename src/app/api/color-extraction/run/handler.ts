import { after, NextRequest, NextResponse } from 'next/server';
import { userManager, transactionManager } from '@/storage/database';
import { uploadFromUrlToCozeStorage, uploadToCozeStorage } from '@/lib/dualStorage';
import { isImageEditTimeoutError, runPsydoImageEditWithMetaFromUrl } from '@/lib/psydoImageEdits';
import { getColorExtractionPoints, getGeneratePsdPoints } from '@/lib/pricing';
import { tryCreateAndUploadResultThumbnailFromUrl } from '@/lib/resultThumbnail';
import { getCookieUserId, isBodyUserMismatch } from '@/lib/serverAuth';
import { readDevPreviewUser } from '@/lib/devPreviewUser';

const COLOR_EXTRACTION_POINTS = getColorExtractionPoints();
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

// 彩绘提取提示词（RunningHub g-2 保真提取版，失败时回退 g31）
const COLOR_EXTRACTION_PROMPT = `任务：从手机壳商品图中提取和还原手机壳背面的彩绘印刷图案，输出可用于印刷生产的正视平面图。

最高优先级：
1. 尽量 1:1 临摹原图案：构图、主体位置、文字相对位置、颜色、线条粗细、笔触、贴纸边缘、图案层次都要接近原图。
2. 色彩要贴近原商品图中的印刷颜色：不要自动增强饱和度，不要改成更鲜艳，不要变灰，不要换色；保持原图红、黑、白、黄、紫、绿等真实观感。
3. 不要重新设计，不要二创，不要新增原图没有的角色、文案、装饰、图标、边框。
4. 不要把商品图变成新的手机壳效果图；最终只要平面印刷稿。

必须移除：
- 手、手指、指甲、袖口、桌面、书本、背景、阴影、商品拍摄高光；
- 手机壳实体外轮廓、厚边、透明壳材质、侧边、按键；
- 摄像头孔、镜头、镜头圈、闪光灯、摄像头凸台；
- 任何不属于印刷图案本身的硬件结构。

必须保留：
- 原图中真实印在手机壳背面的所有彩绘和印刷内容，包括角色、插画、贴纸、文字、点阵、底纹、花草、小图标、边缘装饰和背景底色；
- 如果文字清楚，尽量保留原文字形和排版；如果文字很小或模糊，只保留相似笔画和视觉占位，不要改成完全不同的新句子；
- 如果一张图里有多款手机壳，请分别提取每一款的背面图案，并以整齐的平面稿并排展示，不要合并成一款，也不要遗漏。

遮挡和缺失处理：
- 被摄像头、手指、壳体反光遮住的区域，只能根据周围已有图案做最小必要补全；
- 补全的目标是让印刷稿完整，不是让画面更好看；禁止发挥创意；
- 图案边缘要完整，四周留少量安全边距，禁止再次裁切。

输出格式：
- 正视、平整、二维、清晰；
- 保持接近原手机壳背面长条比例；
- 图案干净，无商品摄影感、无水印、无噪点、无压缩痕迹、无锯齿；
- 不要出现手机壳孔位、壳体模型、摄像头区域或手持展示图。`;

// ========== Psydo 图生图 API - 彩绘提取（唯一接口） ==========

/**
 * 调用 RunningHub rhart-image-g-2 进行保真彩绘提取，失败时回退 g31-flash
 */
async function submitCozeWorkflowExtractionTask(imageUrl: string, localMaterialOrigin?: string): Promise<{ success: boolean; resultUrl?: string; errorMsg?: string; isTimeout?: boolean }> {
  console.log(`[Psydo彩绘提取] ========== 开始彩绘提取 ==========`);
  console.log(`[Psydo彩绘提取] 图片URL: ${imageUrl.substring(0, 80)}...`);

  try {
    const editResult = await runPsydoImageEditWithMetaFromUrl({
      imageUrl,
      prompt: COLOR_EXTRACTION_PROMPT,
      size: '1024x1792',
      quality: 'high',
      timeoutMs: COLOR_EXTRACTION_IMAGE_EDIT_TIMEOUT_MS,
      runningHubRoute: 'color-extraction-fidelity',
      runningHubRouteTimeoutMs: 180000,
      localMaterialOrigin,
    });
    const resultBuffer = editResult.buffer;

    const fileName = `color-extraction/results/${Date.now()}-${Math.floor(Math.random() * 10000)}.png`;
    const persistedUrl = await uploadToCozeStorage(resultBuffer, fileName, 'image/png');

    console.log(`[Psydo彩绘提取] ========== 彩绘提取成功 ==========`);
    console.log(`[Psydo彩绘提取] 实际模型: ${editResult.meta.model}`);
    console.log(`[Psydo彩绘提取] 提取图片URL: ${persistedUrl.substring(0, 80)}...`);
    return {
      success: true,
      resultUrl: persistedUrl,
    };
  } catch (error: unknown) {
    console.error(`[Psydo彩绘提取] ========== 彩绘提取失败 ==========`);
    console.error(`[Psydo彩绘提取] 错误:`, error instanceof Error ? error.message : error);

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
 * 提取彩绘（使用 Psydo 图生图 API）
 * @param imageUrl 图片URL
 * @returns 提取结果
 */
async function extractColorExtraction(imageUrl: string, localMaterialOrigin?: string): Promise<{ success: boolean; resultUrl?: string; errorMsg?: string; isTimeout?: boolean }> {
  console.log(`[彩绘提取] ========== 开始彩绘提取（Psydo 图生图 API） ==========`);

  try {
    const result = await submitCozeWorkflowExtractionTask(imageUrl, localMaterialOrigin);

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
  } = params;
  let shouldRefund = true;

  try {
    console.log(`[彩绘提取2工作流] ========== 开始彩绘提取工作流（Psydo 图生图彩绘提取API，PSD手动生成） ==========`);

    const actualExtractionMode = 'full';
    const extractionResult: ExtractionTaskResult = await extractColorExtraction(imageUrl, localMaterialOrigin);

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
          points: COLOR_EXTRACTION_POINTS,
          actualPoints: COLOR_EXTRACTION_POINTS,
        });
      } else {
        await transactionManager.updateTransaction(finalOrderId, {
          status: '成功',
          resultData: extractionImageUrl,
          uploadedImage: imageUrl,
          remainingPoints: chargedRemainingPoints,
          points: COLOR_EXTRACTION_POINTS,
          actualPoints: COLOR_EXTRACTION_POINTS,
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
        const refundedUser = await userManager.addPointsAtomically(userId, COLOR_EXTRACTION_POINTS);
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
        const refundedUser = await userManager.addPointsAtomically(userId, COLOR_EXTRACTION_POINTS);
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

    if (currentPoints < COLOR_EXTRACTION_POINTS) {
      return NextResponse.json(
        {
          success: false,
          message: '积分不足',
          debug: {
            currentPoints,
            requiredPoints: COLOR_EXTRACTION_POINTS,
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
      chargedRemainingPoints = Math.max(0, currentPoints - COLOR_EXTRACTION_POINTS);
      console.log(`[彩绘提取2工作流] 本地预览模式：跳过数据库订单和真实扣积分，直接执行模型验收`);
      const extractionResult = await extractColorExtraction(imageUrl, request.nextUrl.origin);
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
      description: '手机壳彩绘提取',
      prompt: finalPrompt,
      points: COLOR_EXTRACTION_POINTS,
      remainingPoints: currentPoints,
      resultData: null,
      uploadedImage: imageUrl,
      requestParams: JSON.stringify({
        imageUrl: imageUrl,
        extractionMode: 'full',
        actualExtractionMode: 'pending', // 后续更新
        psdPoints: PSD_POINTS,
        psdGenerationStatus: 'pending',
        psdPointsCharged: false,
        workflow: '彩绘提取工作流（Psydo 图生图 API，PSD需手动生成）',
      }),
      status: '处理中',
    });

    console.log(`[彩绘提取2工作流] 订单记录已创建`);

    const chargedUser = await userManager.deductPointsAtomically(userId, COLOR_EXTRACTION_POINTS);
    if (!chargedUser) {
      await transactionManager.updateTransaction(finalOrderId, {
        status: '失败',
        resultData: JSON.stringify({ error: '积分不足' }),
        actualPoints: 0,
      });
      return NextResponse.json(
        { success: false, message: `积分不足，当前积分：${currentPoints}，需要：${COLOR_EXTRACTION_POINTS}` },
        { status: 400 }
      );
    }

    colorExtractionPointsCharged = true;
    chargedRemainingPoints = chargedUser.points;
    await transactionManager.updateTransaction(finalOrderId, {
      actualPoints: COLOR_EXTRACTION_POINTS,
      remainingPoints: chargedRemainingPoints,
    });
    console.log(`[彩绘提取2工作流] 用户积分已预扣: ${currentPoints} -> ${chargedRemainingPoints}`);

    colorExtractionPointsCharged = false;
    after(async () => {
      await processColorExtractionJob({
        userId,
        imageUrl,
        finalOrderId,
        chargedRemainingPoints,
        localMaterialOrigin: request.nextUrl.origin,
      });
    });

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
        const refundedUser = await userManager.addPointsAtomically(userId, COLOR_EXTRACTION_POINTS);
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
