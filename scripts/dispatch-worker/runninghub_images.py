"""Reviewed single-output image contracts, shared by the worker and the packaged Skill.

Sources: HM-RunningHub/ComfyUI_RH_OpenAPI developer-kit/model-registry.public.json
and www.runninghub.ai/openapi/v2. Only the host maps model names to endpoints.
"""
from typing import NamedTuple


class Tool(NamedTuple):
    endpoint: str
    max_refs: int
    prompt_limit: int
    options: dict
    max_mb: int = 10

    def payload(self, prompt, urls):
        if not 1 <= len(urls) <= self.max_refs:
            raise ValueError(f'需要 1 至 {self.max_refs} 张参考图')
        if not self.prompt_limit:
            return dict(self.options, imageUrl=urls[0])
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > self.prompt_limit:
            raise ValueError(f'请用 1 至 {self.prompt_limit} 字说明改动和保留区域')
        return dict(self.options, imageUrls=urls, prompt=prompt)


TOOLS = {
    'flux-3-image': Tool('rhart-image-flux3/image-to-image', 8, 12000, dict(aspectRatio='auto', resolution='2k')),
    'flux-3-klein': Tool('rhart-image-flux3-klein/image-to-image', 8, 12000,
                         dict(aspectRatio='auto', resolution='2k', outputFormat='png')),
    **{f'qwen-{v}': Tool(f'alibaba/qwen-image-{v}/image-edit', 3, 800 if v.startswith('2') else 3000,
                         dict(imageNum=1)) for v in ('2.0','2.0-pro','3.0','3.0-pro')},
    'wan-2.7': Tool('alibaba/wan-2.7/image-edit', 8, 2048, {}),
    'wan-2.7-pro': Tool('alibaba/wan-2.7/image-edit-pro', 8, 2048, {}),
    **{f'seedream-{v}': Tool(f'seedream-v{v}/image-to-image', 8, 2000,
                             dict(resolution='2k', sequentialImageGeneration='disabled', maxImages=1))
       for v in ('4','4.5','4.7','5-lite')},
    **{f'seedream-{v}': Tool(f'seedream-v{v}/image-to-image', 8, 5000,
                             dict(resolution='2K' if v=='5.5' else '2k', outputFormat='png'), 10 if v=='5-pro' else 30)
       for v in ('5-flash','5-pro','5.5')},
    **{f'topaz-{name}': Tool('topazlabs/image-'+endpoint, 1, 0, dict(outputFormat='png'), 50)
       for name, endpoint in {
           'lettering':'gigapixel-text-and-shapes', 'art':'gigapixel-art-and-cgi',
           'low-res':'gigapixel-low-resolution-2', 'standard':'gigapixel-standard-2',
           'faithful':'upscale-high-fidelity-v3', 'transparent':'upscale-transparent',
       }.items()},
}


def skill():
    rows = '\n'.join(f'| {name} | {tool.max_refs} | {tool.prompt_limit or "仅增强"} |' for name, tool in TOOLS.items())
    return '''---
name: runninghub-images
description: 网站画师按需选择 RunningHub 图生图、局部编辑、透明图或字形增强。仅在本轮明确可用时使用。
---

按本单还原度自主选法，不需要依次尝试。原照或 PSD 能直接取材就保留原像素；局修可先裁同面区域，回图按原位合回。
FLUX、Qwen、Wan、Seedream 可用参考图重建或局修。Topaz 仅增强现有图，lettering 用于字形，art 用于插画，transparent 用于已有透明图；不靠增强猜字或去反光。比对印刷边界、字腔、透明度和颜色，不把输出当作已验收。

沿用 generate 动作，model 写下表标识，mode 为 single。references 用本单文件名，prompt 说明目标与保留区域，size 为目标画布。增强类 prompt 只记用途，不发送。没有指定先后顺序。
仅制作程序提交，不读凭据、不请求网址。已拒绝的请求不换通道重发。回执不明保留原任务待核。锁稿、仅分层或本地续作不生图。

| model | 最多参考图 | 提示字数上限 |
| --- | ---: | ---: |
''' + rows + '\n'
