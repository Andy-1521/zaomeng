# 局部保真修复（按需选用）

适用于已有原照、已授权素材和回图。可选用或组合，不要求先超分，不改变生图选择、计费和锁稿规则。它只提清，不会自动去壳、校正透视、恢复被遮挡的原文或生成成稿。

在项目根用指定 Python（`-B`），读写本单目录。先分清镜头和背板是否同一平面；需要时用 `pt.rectify(photo, quad, (w,h))` 校正，保留有意的斜字、异形及非全屏边距。

```python
import sys
sys.path.insert(0, '.agents/skills/phone-case-print-extraction/scripts')
import print_tools as pt
from print_restore import restore

# patch 为原图裁出的 RGB/RGBA。按需选一种，复用结果。
clear = restore(patch, 'fidelity')
# 或按区组合；两个蒙版均为原裁片尺寸 L，白色生效，最后保护不改处。
part = restore(patch, 'direct', zones=[('fidelity', subject)], protect=lettering)
```

- `direct` 直接放大；`sharp` 保边锐化；`fidelity` 保留画风；`art` 净化线稿，可能简化细节；`hybrid` 按原图差异混合两个模型和锐化结果，耗时较长。优先处理有需要的局部，每片最多 40 万源像素，大图裁片留重叠，按原坐标放回。默认四倍，`scale=1` 原尺寸、`2/3/4` 等比。蒙版按列表顺序覆盖，`protect` 最后覆盖。依赖缺失可用其他方法，勿安装、下载或重试付费请求。
- `pt.extract(patch, paper=(r,g,b), area=region, keep=light)` 可估算平滑底的透明印花，或用 `samples=[(l,t,r,b)]` 替换 paper；area 限区、keep 保白，都是可选同尺寸 L 图。`pt.repair(image, mask, patch)` 仅改蒙版内。需要时用 `pt.trace`、`pt.redraw` 处理局部，不用几何描边替换清楚的五官和水彩笔触。
- 把原照和候选同位置放大，在既有自检中对照表情、姿势、排线、字形和小字；留意反光残边、文字变形、模型补错笔画。保留原有正确细节，只修有证据的差异。清晰不等于像，推补不当作原文。已锁稿或仅分层时复用，不新增复审环节。
