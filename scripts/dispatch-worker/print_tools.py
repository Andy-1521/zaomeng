"""Optional in-memory helpers for individual print planes. All coordinates are local pixels."""
import cv2
import numpy as np
from PIL import Image

from print_alignment import mapping, rectangle, warp


def rectify(photo, quad, size):
    if len(size) != 2 or any(type(n) is not int or n <= 0 for n in size):
        raise ValueError('需要目标平面的宽高')
    matrix = mapping(quad, size)
    if any(not (0 <= x <= photo.width and 0 <= y <= photo.height) for x, y in quad):
        raise ValueError('四角超出实拍')
    return warp(photo, tuple(size), np.linalg.inv(matrix))


def _mask(image, size):
    if image.size != size or image.mode not in ('L', '1'):
        raise ValueError('蒙版须为同尺寸灰度图，RGBA 请取 A 通道')
    return np.asarray(image.convert('L'))


def _paper(rgb, paper, samples):
    if (paper is None) == (samples is None):
        raise ValueError('指定底色或一组空白取样框，二选一')
    if paper is not None:
        color = np.asarray(paper, dtype=np.float32)
        if color.shape != (3,) or not ((0 <= color) & (color <= 255)).all():
            raise ValueError('底色须为 RGB 三元组')
        return color
    h, w = rgb.shape[:2]
    points, colors = [], []
    for box in samples:
        l, t, r, b = rectangle(box, (w, h))
        points.append([1, (l+r-1)/2, (t+b-1)/2])
        colors.append(np.median(rgb[t:b, l:r], axis=(0, 1)))
    if len(points) == 1:
        return colors[0]
    if len(points) < 3 or np.linalg.matrix_rank(points) < 3:
        raise ValueError('取一框估纯底，或至少三个不共线的框估渐变底')
    base, dx, dy = np.linalg.lstsq(points, colors, rcond=None)[0].astype(np.float32)
    return np.clip(base + np.arange(w, dtype='f')[:, None]*dx + np.arange(h, dtype='f')[:, None, None]*dy, 0, 255)


def extract(photo, *, paper=None, samples=None, area=None, keep=None, low=8, high=36):
    """Estimate soft ink coverage on a locally smooth backing; never auto-fill holes."""
    if not 0 <= low < high <= 255:
        raise ValueError('需 0 <= low < high <= 255')
    src = np.asarray(photo.convert('RGBA'))
    rgb = src[:, :, :3].astype(np.float32)
    bg = _paper(rgb, paper, samples)
    diff = rgb - bg
    strength = np.max(np.abs(diff), axis=2)
    coverage = np.clip((strength-low)/(high-low), 0, 1)
    if keep is not None:
        coverage = np.maximum(coverage, _mask(keep, photo.size).astype('f')/255)
    # Remove paper tint before masking: a soft selection must not change the ink color.
    ink = bg + diff / np.maximum(coverage[:, :, None], .16)
    alpha = coverage*src[:, :, 3]
    if area is not None:
        alpha *= _mask(area, photo.size).astype('f')/255
    result = np.empty_like(src)
    result[:, :, :3] = np.rint(np.clip(ink, 0, 255))
    result[:, :, 3] = np.rint(alpha)
    result[result[:, :, 3] == 0] = 0
    return Image.fromarray(result)


def enhance(layer, amount=.6):
    """Edge-aware noise cleanup and mild local contrast without changing opacity."""
    if not 0 <= amount <= 2:
        raise ValueError('amount 范围为 0 到 2')
    pixels = np.asarray(layer.convert('RGBA')).copy()
    rgb = cv2.bilateralFilter(pixels[:, :, :3], 5, 22, 2)
    # Normalize the blurred colors by visible coverage so holes do not produce dark rims.
    alpha = pixels[:, :, 3].astype('f')/255
    blur = cv2.GaussianBlur(rgb*alpha[:, :, None], (0, 0), 1.2)
    weight = cv2.GaussianBlur(alpha, (0, 0), 1.2)
    soft = blur / np.maximum(weight[:, :, None], 1e-6)
    pixels[:, :, :3] = np.rint(np.clip(rgb + amount*(rgb-soft), 0, 255))
    pixels[alpha == 0] = 0
    return Image.fromarray(pixels)


def repair(image, mask, patch=None, radius=3):
    """Replace only selected pixels with aligned artwork, or interpolate a small RGB gap."""
    a = _mask(mask, image.size)
    if not a.any():
        return image.copy()
    if patch is None:
        if image.mode != 'RGB' or a.all() or not 0 < radius <= 32:
            raise ValueError('自动补缝需要 RGB、未选中的邻域及有效半径；透明图请提供同位补片')
        patch = Image.fromarray(cv2.inpaint(np.asarray(image), a, radius, cv2.INPAINT_TELEA))
    if patch.size != image.size or patch.mode != image.mode:
        raise ValueError('补片须同尺寸、同模式')
    return Image.composite(patch, image, mask)


def redraw(size, paths, scale=1):
    """Render artist-supplied local Bezier paths at print scale, not enlarged photo pixels."""
    import aggdraw
    if (type(scale) is not int or scale < 1 or len(size) != 2 or
            any(type(n) is not int or n <= 0 for n in size) or size[0]*size[1]*scale**2 > 32000000):
        raise ValueError('使用有效局部尺寸、正整数倍率，输出不超过 3200 万像素')
    layer = Image.new('RGBA', (size[0]*scale, size[1]*scale))
    draw = aggdraw.Draw(layer)
    # The symbol transform scales the geometry but not the pen width.
    draw.settransform((scale, 0, 0, 0, scale, 0))
    for data, fill, stroke, width in paths:
        pen = aggdraw.Pen(stroke, width*scale) if stroke else None
        brush = aggdraw.Brush(fill) if fill else None
        draw.symbol((0, 0), aggdraw.Symbol(data), pen, brush)
    draw.flush()
    return layer


def trace(mask, threshold=128, tolerance=.6):
    """Return SVG path data for one color, including counters (fill-rule=evenodd)."""
    if not 1 <= threshold <= 255 or not 0 <= tolerance <= 10:
        raise ValueError('检查轮廓阈值及简化精度')
    binary = (_mask(mask, mask.size) >= threshold).astype('uint8')
    outlines, _ = cv2.findContours(binary, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    parts = []
    for contour in outlines:
        points = cv2.approxPolyDP(contour, tolerance, True).reshape(-1, 2)
        if len(points) < 3:
            raise ValueError('存在退化细线或散点，可清理蒙版、降低简化精度或保留原像素')
        parts.append('M' + ' L'.join(f'{x},{y}' for x, y in points) + 'Z')
    return ' '.join(parts)
