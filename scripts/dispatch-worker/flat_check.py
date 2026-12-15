"""Prepare an order-local visual comparison without another generation or network call."""
import hashlib
import json
from pathlib import Path
import sys

from PIL import Image, ImageOps


def prepare(directory, regions):
    if not isinstance(regions, list) or not 1 <= len(regions) <= 3:
        raise ValueError('选取 1 至 3 对同一位置的局部')
    order = directory/'order.json'
    photos = json.loads(order.read_text())['inputs']['photo']
    flat = directory/'flat.png'
    image = Image.open(flat).convert('RGBA')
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
    path = directory/'flat-check.jpg'
    board.save(path,quality=94,subsampling=0)
    receipt={name:hashlib.sha256(file.read_bytes()).hexdigest() for name,file in [('order',order),('flat',flat),('board',path)]}
    receipt['photos'] = [hashlib.sha256((directory/name).read_bytes()).hexdigest() for name in photos]
    (directory/'flat-check.json').write_text(json.dumps(dict(receipt,regions=regions)))
    return path


if __name__=='__main__':
    print(prepare(Path(__file__).parent,json.loads(sys.argv[1])))
