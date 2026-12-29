"""Optional order-local perspective proof. Never changes artwork or scores a pass."""
import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps


def mapping(quad, size):
    q = np.asarray(quad, dtype=float)
    if q.shape != (4, 2) or not np.isfinite(q).all():
        raise ValueError('quad 需要四个实拍坐标')
    edges = np.roll(q, -1, axis=0) - q
    a, b = edges.T
    if np.any(a*np.roll(b, -1) - b*np.roll(a, -1) <= 1):
        raise ValueError('四角须按左上、右上、右下、左下顺序围成凸四边形')
    w, h = size
    rows, values = [], []
    for (x, y), (u, v) in zip(q, [(0, 0), (w, 0), (w, h), (0, h)]):
        rows.extend(([x, y, 1, 0, 0, 0, -u*x, -u*y], [0, 0, 0, x, y, 1, -v*x, -v*y]))
        values.extend((u, v))
    return np.append(np.linalg.solve(rows, values), 1).reshape(3, 3)


def project(matrix, point):
    x, y, z = matrix @ [*point, 1]
    return np.array([x/z, y/z])


def warp(image, size, output_to_input):
    # Pillow's perspective sampler takes the inverse of the forward transform.
    coeff = (output_to_input / output_to_input[2, 2]).ravel()[:8]
    return image.transform(size, Image.Transform.PERSPECTIVE, coeff, Image.Resampling.BICUBIC)


def rectangle(box, size):
    l, t, r, b = box
    if not all(type(i) is int for i in box) or not (0 <= l < r <= size[0] and 0 <= t < b <= size[1]):
        raise ValueError('区域须在画布内，格式为 [左,上,右,下]')
    return box


def edge_map(image):
    gray = image.convert('L').filter(ImageFilter.GaussianBlur(1))
    return gray.filter(ImageFilter.FIND_EDGES).point(lambda x: min(255, x*5))


def sheet(items, columns, cell):
    w, h = cell
    canvas = Image.new('RGB', (columns*w, ((len(items)+columns-1)//columns)*(h+24)), '#20262a')
    draw = ImageDraw.Draw(canvas)
    for i, (label, image) in enumerate(items):
        x, y = i % columns*w, i // columns*(h+24)
        tile = ImageOps.contain(image, cell, Image.Resampling.LANCZOS)
        canvas.paste(tile, (x+(w-tile.width)//2, y+24+(h-tile.height)//2))
        draw.text((x+8, y+5), label, fill='white')
    return canvas


def run(config):
    spec = json.loads(config.read_bytes())

    def load(name):
        path = config.parent / name
        if path.name != name or path.is_symlink() or not path.is_file():
            raise ValueError('只读取配置同目录的图片')
        with Image.open(path) as im:
            return im.convert('RGBA')

    photo = load(spec.get('photo', 'photo-0.png')).convert('RGB')
    draft = load(spec.get('draft', 'flat.png'))
    box = rectangle(spec.get('box', [0, 0, *draft.size]), draft.size)
    art = draft.crop(box)
    quad = spec['quad']
    matrix = mapping(quad, art.size)
    if any(not (0 <= x <= photo.width and 0 <= y <= photo.height) for x, y in quad):
        raise ValueError('四角超出实拍')
    crop = rectangle(spec.get('crop', [0, 0, *art.size]), art.size)
    offsets = {}
    for label, (x, y, u, v) in spec.get('points', {}).items():
        ref = project(matrix, (x, y))
        actual = np.array([u-box[0], v-box[1]])
        if not all(np.all((p >= -1e-6) & (p <= np.array(art.size)+1e-6)) for p in (ref, actual)):
            raise ValueError('标记点不在对照平面内：' + label)
        diff = actual - ref
        offsets[label] = dict(reference=ref.round(2).tolist(), draft=actual.tolist(),
                              dx_dy_px=diff.round(2).tolist(), dx_dy_pct=(100*diff/art.size).round(3).tolist())

    rect = warp(photo, art.size, np.linalg.inv(matrix))
    proof = Image.new('RGB', art.size, spec.get('backing', '#929292'))
    proof.paste(art, mask=art.getchannel('A'))
    overlay = Image.blend(rect, proof, .5)
    a, b = edge_map(rect), edge_map(proof)
    edges = Image.merge('RGB', (b, a, Image.fromarray(np.maximum(a, b))))
    back = warp(art, photo.size, matrix)
    mask = Image.new('L', photo.size)
    ImageDraw.Draw(mask).polygon([tuple(p) for p in quad], fill=128)
    on_photo = Image.composite(Image.alpha_composite(photo.convert('RGBA'), back).convert('RGB'), photo, mask)
    items = [('Photo / rectified', rect), ('Draft', proof), ('50% overlay', overlay),
             ('Cyan: photo / pink: draft', edges), ('Projected on photo', on_photo)]
    out = config.with_suffix('')
    out.mkdir(exist_ok=False)
    for name, (_, image) in zip(('rectified', 'draft', 'overlay', 'edges', 'on-photo'), items):
        image.save(out / (name+'.png'))
    sheet(items, 5, (300, 600)).save(out/'board.jpg', quality=95, subsampling=0)
    if 'crop' in spec:
        sheet([(title, im.crop(crop)) for title, im in items[:4]], 2, (512, 384)).save(out/'detail.png')
    (out/'offsets.json').write_text(json.dumps(offsets, ensure_ascii=False, indent=2), encoding='utf-8')
    return out


if __name__ == '__main__':
    print(run(Path(sys.argv[1])))
