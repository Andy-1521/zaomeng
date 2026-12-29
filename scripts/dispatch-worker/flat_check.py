"""Prepare an order-local visual comparison without another generation or network call."""
import hashlib
import io
import json
from pathlib import Path
import re
import sys

from PIL import Image, ImageChops, ImageOps


def detail_hints(image, regions):
    """Flag sampling and mask risks, never decide whether the artwork passes."""
    hints = []
    for i, (_, x, y, r, b, u, v, s, t) in enumerate(regions, 1):
        scale = max((s-u)/(r-x), (t-v)/(b-y))
        if scale >= 2:
            hints.append(f'局部{i} 原照{r-x}x{b-y}到成稿{s-u}x{t-v}，单边最大约{scale:.1f}倍；框选和透视也会影响倍率，按实际笔画判断。')

    # Two separated print runs cut off at exactly the same row can indicate
    # a rectangular mask crossing multiple features. Ignore canvas edges.
    alpha = image.getchannel('A')
    if alpha.getextrema()[0] > 80 or alpha.height < 2:
        return hints
    run = re.compile(rb'\xff{%d,}' % max(10, image.width//70))
    best = None
    # Resampling softens hard cuts, so compare ink to near-clear on both sides.
    # Work in strips to avoid multiple extra full-size buffers on large PSDs.
    for top in range(1, image.height, 256):
        strip = alpha.crop((0,top-1,image.width,min(top+256,image.height)))
        ink = strip.point(lambda a: 255 if a >= 160 else 0)
        clear = strip.point(lambda a: 255 if a <= 80 else 0)
        for before, after in ((clear, ink), (ink, clear)):
            edges = ImageChops.darker(ImageChops.offset(before,0,1),after).tobytes()
            for dy in range(1, strip.height):
                row = edges[dy*image.width:(dy+1)*image.width]
                spans = [m.span() for m in run.finditer(row) if m.start() and m.end() < image.width]
                for (left, end), (start, right) in zip(spans, spans[1:]):
                    if 2 <= start-end <= image.width//5:
                        candidate = (end-left+right-start, top+dy-1, left, right)
                        if best is None or candidate > best:
                            best = candidate
    if best:
        _, y, left, right = best
        hints.append(f'成稿 y={y}、x={left}至{right} 有多段同高透明直边，按原照区分截断和设计直边。')
    return hints


def ink_hint(image):
    """Surface a subtle cast in a nearly monochrome transparent print, not a color correction."""
    if image.getchannel('A').getextrema()[0] != 0:
        return ''
    sample = image.resize((128,128),Image.Resampling.NEAREST)
    pixels = [p[:3] for p in sample.getdata() if p[3] >= 180]
    if len(pixels) < 32:
        return ''
    from collections import Counter
    color, hits = Counter(pixels).most_common(1)[0]
    if hits < len(pixels)*.9 or not 12 <= max(color)-min(color) <= 60:
        return ''
    return '#%02X%02X%02X' % color


def build_board(directory, regions, photos, image):
    if not isinstance(regions, list) or not 1 <= len(regions) <= 3:
        raise ValueError('选取 1 至 3 对同一位置的局部')
    board = Image.new('RGB', (960,640+288*len(regions)), '#303237')

    def place(source, x, y, width, height, background):
        tile = ImageOps.contain(source,(width-6,height-6),Image.Resampling.LANCZOS)
        tile = Image.alpha_composite(Image.new('RGBA',tile.size,background),tile)
        board.paste(tile,(x+(width-tile.width)//2,y+(height-tile.height)//2))

    def crop(source, box):
        x,y,r,b = box
        if not (0 <= x < r <= source.width and 0 <= y < b <= source.height):
            raise ValueError('请按原图和成稿各自的尺寸框选局部')
        return source.crop(box)

    for i, region in enumerate(regions):
        if (not isinstance(region,list) or len(region)!=9 or not all(type(v) is int for v in region)
                or not 0 <= region[0] < len(photos) or region in regions[:i]):
            raise ValueError('请使用不同的局部，每项为原照序号和两组矩形整数坐标')
        photo = Image.open(directory/photos[region[0]]).convert('RGBA')
        if i==0:
            place(photo,0,0,480,640,'white')
            place(image,480,0,480,640,'#8a99a6')
        y = 640+i*288
        place(crop(photo,region[1:5]),0,y,480,288,'white')
        detail = crop(image,region[5:])
        colors = ('#eeeeee','#191c22','#00b68a') if detail.getchannel('A').getextrema()[0]<255 else ('white',)
        width = 480//len(colors)
        for j,color in enumerate(colors):
            place(detail,480+j*width,y,width,288,color)
    output = io.BytesIO()
    board.save(output,format='JPEG',quality=94,subsampling=0)
    return output.getvalue()


def prepare(directory, regions):
    order = directory/'order.json'
    photos = json.loads(order.read_bytes())['inputs']['photo']
    flat = directory/'flat.png'
    image = Image.open(flat).convert('RGBA')
    path = directory/'flat-check.jpg'
    path.write_bytes(build_board(directory,regions,photos,image))
    receipt={name:hashlib.sha256(file.read_bytes()).hexdigest() for name,file in [('order',order),('flat',flat),('board',path)]}
    receipt['photos'] = [hashlib.sha256((directory/name).read_bytes()).hexdigest() for name in photos]
    hints = detail_hints(image, regions)
    if hints:
        receipt['detailHints'] = hints
    hint = ink_hint(image)
    if hint:
        receipt['inkColor'] = hint
    (directory/'flat-check.json').write_text(json.dumps(dict(receipt,regions=regions)))
    return path


if __name__=='__main__':
    directory = Path(__file__).parent
    print(prepare(directory,json.loads(sys.argv[1])))
    receipt = json.loads((directory/'flat-check.json').read_bytes())
    print('boardSha256:',receipt['board'])
    for hint in receipt.get('detailHints', []):
        print('选查：', hint)
    if receipt.get('inkColor'):
        print('单色线条实测',receipt['inkColor'],'并非中性灰。请区分底材染色和实际印色，detail 记下色值与依据。')
