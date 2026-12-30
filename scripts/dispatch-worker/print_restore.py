"""Local print restoration. Input and masks are PIL images in source coordinates."""
from hashlib import sha256
import os
from pathlib import Path
import sys

import cv2
import numpy as np
from PIL import Image

from print_tools import _mask


RUNTIME = Path(__file__).resolve().parent / 'restore_runtime'
WEIGHTS = {
    'fidelity': ('4576ed5c2fc5fa250d3c3d585ef02248f26abdfc1867088078f501fe71e5d61e',
                 '8a135402b4f39286121b76abb47601a6b7b7e8d4f3e999a5aaa45ed277824fb4'),
    'art': ('2b8fb6e0ae4d2d85704ca08c119a2f5ea40add4f2ecd512eb7f4cd44b6127ed4',
            'fe01c269cfd10cdef8e018ab66ebe750cf79c7af4d1f9c16c737e1295229bacc'),
}


def _network(mode):
    paths = [RUNTIME / (mode + suffix) for suffix in ('.param', '.bin')]
    for path, expected in zip(paths, WEIGHTS[mode]):
        if not path.is_file() or sha256(path.read_bytes()).hexdigest() != expected:
            raise RuntimeError('离线超分文件缺失或与已验版本不符，可改用 direct 或 sharp')
    if sys.platform == 'win32':
        sys.path.insert(0, str(RUNTIME))
    try:
        import ncnn
    finally:
        if sys.platform == 'win32':
            sys.path.pop(0)
    if sys.platform == 'win32' and Path(ncnn.__file__).resolve().parent != RUNTIME / 'ncnn':
        raise RuntimeError('未载入随项目安装的本地推理库')
    net = ncnn.Net()
    net.opt.num_threads = 2
    net.opt.use_vulkan_compute = False
    net.opt.use_fp16_arithmetic = False
    net.opt.use_fp16_storage = False
    # Launch from the project root: relative paths avoid the non-ASCII station prefix.
    if net.load_param(os.path.relpath(paths[0])) != 0:
        raise RuntimeError('超分参数加载失败')
    if net.load_model(os.path.relpath(paths[1])) != 0:
        raise RuntimeError('超分权重加载失败')

    def predict(tile):
        inp = np.ascontiguousarray(tile.transpose(2, 0, 1), dtype='f') / 255
        with net.create_extractor() as ex:
            if ex.input('data', ncnn.Mat(inp).clone()) != 0:
                raise RuntimeError('超分输入失败')
            rc, result = ex.extract('output')
            if rc != 0:
                raise RuntimeError('超分计算失败')
            pixels = np.array(result).transpose(1, 2, 0)
            if pixels.shape != (4*tile.shape[0], 4*tile.shape[1], 3) or not np.isfinite(pixels).all():
                raise RuntimeError('超分结果无效')
            return np.clip(pixels*255 + .5, 0, 255).astype('uint8')

    return predict


def _tiles(src, mode):
    predict = _network(mode)
    h, w = src.shape[:2]
    margin, tile = 20, 152
    padded = np.pad(src, ((margin, margin), (margin, margin), (0, 0)), mode='reflect')
    out = np.empty((4*h, 4*w, 3), dtype='uint8')
    p = margin*4
    for top in range(0, h, tile):
        for left in range(0, w, tile):
            bottom, right = min(h, top+tile), min(w, left+tile)
            patch = predict(padded[top:bottom+2*margin, left:right+2*margin])
            out[top*4:bottom*4, left*4:right*4] = patch[p:-p, p:-p]
    return out


def _sharpen(im):
    gray = cv2.cvtColor(im, cv2.COLOR_RGB2GRAY).astype('f')
    diff = gray - cv2.GaussianBlur(gray, (0, 0), 3.4)
    return np.clip(im + (.94*diff/(1+abs(diff)/45))[:, :, None] + .5, 0, 255).astype('uint8')


def _hybrid(src, sharp, high, art):
    h, w = src.shape[:2]
    mix = cv2.addWeighted(high, .76, art, .24, 0)
    delta = src.astype('f') - cv2.resize(mix, (w, h), interpolation=cv2.INTER_AREA)
    # Reduce the model's contribution where it disagrees with the photographed pixels.
    confidence = np.exp(-np.mean(abs(delta), axis=2)/24)
    alpha = .30 + .67*cv2.resize(confidence, (w*4, h*4))[:, :, None]
    corrected = sharp + (mix.astype('f')-sharp)*alpha
    corrected += .55*cv2.resize(delta, (w*4, h*4), interpolation=cv2.INTER_CUBIC)
    return np.clip(corrected+.5, 0, 255).astype('uint8')


def restore(image, mode='fidelity', *, zones=(), protect=None, scale=4):
    """Choose a base treatment, then apply (mode, L mask) pairs in order. White protects original."""
    if image.mode not in ('RGB', 'RGBA') or type(scale) is not int or not 1 <= scale <= 4:
        raise ValueError('需要 RGB/RGBA 图片，输出倍率为 1 至 4 的整数')
    if image.width*image.height > 400000 or min(image.size) < 1:
        raise ValueError('请先裁出需提清的区域，每次不超过 40 万源像素')
    zones = list(zones)
    for method, _ in [(mode, None), *zones]:
        if method not in ('direct', 'sharp', 'fidelity', 'art', 'hybrid'):
            raise ValueError('未知的本地处理方式')
    for _, mask in zones:
        _mask(mask, image.size)
    if protect is not None:
        _mask(protect, image.size)
    size = (image.width*4, image.height*4)
    final = (image.width*scale, image.height*scale)
    if protect is not None and protect.getextrema()[0] == 255:
        return image.resize(final, Image.Resampling.LANCZOS)
    rgba = image.mode == 'RGBA'
    src = np.asarray(image.convert('RGB'))
    if rgba:
        # Extend visible colours into empty pixels, never let a hidden RGB matte bleed in.
        empty = np.asarray(image.getchannel('A')) == 0
        if empty.all():
            return Image.new('RGBA', final)
        if empty.any():
            _, labels = cv2.distanceTransformWithLabels(empty.astype('uint8'), cv2.DIST_L2, 5,
                                                       labelType=cv2.DIST_LABEL_PIXEL)
            src = src[~empty][labels-1]
    cache = {}

    def get(method):
        if method not in cache:
            if method == 'direct':
                value = cv2.resize(src, size, interpolation=cv2.INTER_LANCZOS4)
            elif method == 'sharp':
                value = _sharpen(get('direct'))
            elif method == 'hybrid':
                value = _hybrid(src, get('sharp'), get('fidelity'), get('art'))
            else:
                value = _tiles(src, method)
            cache[method] = value
        return cache[method]

    def patch_for(method):
        if scale == 1 and method == 'direct':
            return image.convert('RGB')
        patch = Image.fromarray(get(method))
        return patch if final == size else patch.resize(final, Image.Resampling.LANCZOS)

    result = patch_for(mode)
    for method, mask in zones:
        if not mask.getbbox():
            continue
        patch = patch_for(method)
        result = Image.composite(patch, result, mask.convert('L').resize(final, Image.Resampling.NEAREST))
    if rgba:
        alpha = image.getchannel('A').resize(final, Image.Resampling.BILINEAR)
        result.putalpha(alpha)
        result.paste((0, 0, 0, 0), mask=alpha.point(lambda a: 255 if not a else 0))
    if protect is not None:
        original = image.resize(final, Image.Resampling.LANCZOS)
        result = Image.composite(original, result, protect.convert('L').resize(final, Image.Resampling.NEAREST))
    return result
