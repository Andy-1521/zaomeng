import type { NextRequest } from 'next/server';
import sharp from 'sharp';
import { z } from 'zod';
import { getDispatchActor } from '@/lib/dispatchActor';
import { canAccessDispatchView } from '@/lib/dispatchPermissions';
import { reviewJson } from '@/lib/dispatchReviewApi';
import { ReviewInputError } from '@/lib/dispatchReviewFiles';
import { readReviewPsd } from '@/lib/dispatchReviewPsd';
import { normalizeMaterialTemplate } from '@/lib/dispatchTemplates';
import type { TemplateChange, TemplateLibrary } from '@/lib/dispatchTemplateLibrary';
import { readTemplateLibrary, writeTemplateLibrary } from '@/storage/database/dispatchTemplateLibrary';

const key = z.string().min(1).max(255);
const file = z.object({ key, name: z.string().max(150) });
const label = z.string().trim().min(1).max(40).regex(/^[^\x00-\x1f]+$/);
const input = z.object({ version: z.number().int().nonnegative(), change: z.discriminatedUnion('action', [
  z.object({action:z.literal('save'), file, label, makeDefault:z.boolean()}),
  z.object({action:z.literal('replace'), key, file}),
  z.object({action:z.literal('rename'), key, label}),
  z.object({action:z.literal('default'), key:key.nullable()}),
  z.object({action:z.literal('remove'), key}),
]) });

async function edit(user: string, library: TemplateLibrary, change: TemplateChange) {
  const {items} = library;
  const index = 'key' in change ? items.findIndex(item => item.key === change.key) : -1;
  if ('key' in change && change.key !== null && index < 0) throw new ReviewInputError('未找到该模板', 404);
  if ('label' in change && items.some((item,i) => i !== index && item.label === change.label))
    throw new ReviewInputError('已有同名模板，请换个名称');
  if (change.action === 'default') library.defaultKey = change.key;
  else if (change.action === 'remove') {
    // Only remove the bookmark. Orders and drafts still reference the original immutable file.
    items.splice(index,1);
    if (library.defaultKey === change.key) library.defaultKey = null;
  } else if (change.action === 'rename') items[index].label = change.label;
  else {
    if (change.action === 'save' && items.length >= 50) throw new ReviewInputError('最多保存 50 个模板');
    try { normalizeMaterialTemplate('自定义', change.file, user); }
    catch { throw new ReviewInputError('请选择自己上传的 PSD 模板'); }
    if (items.some(item => item.key === change.file.key)) throw new ReviewInputError('该模板已收藏');
    const info = await readReviewPsd(change.file.key, null);
    const image = await readReviewPsd(change.file.key, 0);
    if (Buffer.isBuffer(info) || !Buffer.isBuffer(image)) throw new ReviewInputError('无法读取模板预览');
    const thumb = await sharp(image).resize(80,96,{fit:'inside'}).webp({quality:76}).toBuffer();
    const entry = {...change.file, label:change.action === 'save' ? change.label : items[index].label,
      width:info.width, height:info.height, thumbnail:'data:image/webp;base64,' + thumb.toString('base64')};
    if (change.action === 'save') {
      items.unshift(entry);
      if (change.makeDefault) library.defaultKey = entry.key;
    } else {
      items[index] = entry;
      if (library.defaultKey === change.key) library.defaultKey = entry.key;
    }
  }
}

async function libraryRequest(request: NextRequest) {
  try {
    const actor = await getDispatchActor(request);
    if (!actor || !canAccessDispatchView(actor,'mine')) return reviewJson({message:'需要派单用户账号'},403);
    const data = await readTemplateLibrary(actor.id);
    if (request.method === 'POST') {
      if (!request.headers.get('content-type')?.startsWith('application/json')) return reviewJson({message:'请求格式不正确'},415);
      const {version,change} = input.parse(await request.json());
      const conflict = () => reviewJson({message:'模板已在其他窗口更新，请重新打开模板库'},409);
      if (data.version !== version) return conflict();
      await edit(actor.id,data,change);
      if (!await writeTemplateLibrary(actor.id,data)) return conflict();
      data.version++;
    }
    return reviewJson({success:true,data});
  } catch (error) {
    if (error instanceof ReviewInputError) return reviewJson({message:error.message},error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return reviewJson({message:'请检查模板名称和文件'},400);
    return reviewJson({message:'我的模板暂时不可用，请稍后重试'},503);
  }
}

export { libraryRequest as GET, libraryRequest as POST };
