import { NextRequest, NextResponse } from 'next/server'
import { getCookieUserId } from '@/lib/serverAuth';
import { isLocalDevPreviewHost, readDevPreviewUserById } from '@/lib/devPreviewUser';
import { capturedImageManager, materialFolderManager } from '@/storage/database'

function normalizeFolderName(name: unknown) {
  if (typeof name !== 'string') return ''
  return name.trim().replace(/\s+/g, ' ').slice(0, 80)
}

export async function GET(request: NextRequest) {
  const userId = getCookieUserId(request)
  if (!userId) {
    return NextResponse.json({ success: false, error: '未登录' }, { status: 401 })
  }

  try {
    const folders = await materialFolderManager.getUserFolders(userId)
    return NextResponse.json({ success: true, data: folders })
  } catch (error) {
    console.error('[素材文件夹] 加载失败:', error)
    const previewUser = await readDevPreviewUserById(userId, isLocalDevPreviewHost(request.nextUrl.hostname))
    if (previewUser?.id === userId) {
      return NextResponse.json({
        success: true,
        data: [],
        preview: true,
        message: '开发环境使用空文件夹列表预览',
      })
    }

    return NextResponse.json({ success: false, error: '文件夹加载失败，请稍后重试' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  const userId = getCookieUserId(request)
  if (!userId) {
    return NextResponse.json({ success: false, error: '未登录' }, { status: 401 })
  }

  const body = await request.json() as { name?: string }
  const name = normalizeFolderName(body.name)
  if (!name) {
    return NextResponse.json({ success: false, error: '文件夹名称不能为空' }, { status: 400 })
  }

  try {
    const folder = await materialFolderManager.createFolder({ userId, name, sortOrder: 0 })
    return NextResponse.json({ success: true, data: folder })
  } catch (error) {
    console.error('[素材文件夹] 创建失败:', error)
    return NextResponse.json({ success: false, error: '文件夹名称可能已存在' }, { status: 400 })
  }
}

export async function PATCH(request: NextRequest) {
  const userId = getCookieUserId(request)
  if (!userId) {
    return NextResponse.json({ success: false, error: '未登录' }, { status: 401 })
  }

  const body = await request.json() as { id?: string; name?: string }
  const name = normalizeFolderName(body.name)
  if (!body.id || !name) {
    return NextResponse.json({ success: false, error: '缺少文件夹 ID 或名称' }, { status: 400 })
  }

  try {
    const folder = await materialFolderManager.updateFolder(body.id, userId, name)
    if (!folder) {
      return NextResponse.json({ success: false, error: '文件夹不存在' }, { status: 404 })
    }
    return NextResponse.json({ success: true, data: folder })
  } catch (error) {
    console.error('[素材文件夹] 重命名失败:', error)
    return NextResponse.json({ success: false, error: '文件夹名称可能已存在' }, { status: 400 })
  }
}

export async function DELETE(request: NextRequest) {
  const userId = getCookieUserId(request)
  if (!userId) {
    return NextResponse.json({ success: false, error: '未登录' }, { status: 401 })
  }

  const body = await request.json() as { id?: string }
  if (!body.id) {
    return NextResponse.json({ success: false, error: '缺少文件夹 ID' }, { status: 400 })
  }

  await capturedImageManager.updateCapturedImagesByFolder(body.id, userId, { folderId: null })
  const deleted = await materialFolderManager.deleteFolder(body.id, userId)
  if (!deleted) {
    return NextResponse.json({ success: false, error: '文件夹不存在' }, { status: 404 })
  }

  return NextResponse.json({ success: true })
}
