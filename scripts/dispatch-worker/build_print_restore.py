"""Attach the optional offline Windows print skill to an existing verified station zip."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

from print_restore import WEIGHTS
from trial_rules import SKILL

HERE = Path(__file__).resolve().parent
ROOT = f'project/{SKILL}/'
WHEEL = 'ea2b804ace61e77e6aedbbb165bf9856ac7aff6c383712dcd53b2914b639d392'
HINT = ('\n可选本地工具：从项目根用指定 Python，sys.path.insert(0,"'+SKILL+'/scripts") 后 '
        'from print_restore import restore；restore(原图裁片,"fidelity") 本机保真提清，另有保边、插画、混合和分区保护。'
        '按需见同技能 references/print_restore.md。原位对照神态、笔触、字形与边缘，避免为清晰而改变原画；方法自选，无需逐项试用。\n')


def digest(data):
    return sha256(data).hexdigest()


def assets(folder):
    # Upscayl resources/models/{digital-art,high-fidelity}-4x, ncnn 1.0.20261020 cp312 win_amd64.
    files = {}
    for name, hashes in WEIGHTS.items():
        for suffix, expected in zip(('.param','.bin'), hashes):
            file = name + suffix
            data = (folder/file).read_bytes()
            if digest(data) != expected:
                raise ValueError('模型校验失败: '+file)
            files[file] = data
    wheel = folder/'ncnn.whl'
    if digest(wheel.read_bytes()) != WHEEL:
        raise ValueError('Windows ncnn 包校验失败')
    with ZipFile(wheel) as z:
        for name in z.namelist():
            if name in ('ncnn/__init__.py','ncnn/ncnn.cp312-win_amd64.pyd') or (
                    name.startswith('ncnn.libs/') and name.endswith('.dll')):
                files[name] = z.read(name)
        files['LICENSE.txt'] = z.read('ncnn-1.0.20261020.dist-info/licenses/LICENSE.txt')
    return {ROOT+'scripts/restore_runtime/'+name:data for name,data in files.items()}


def build(source, expected, folder, output):
    with ZipFile(source) as z:
        manifest = z.read('manifest.json')
        if digest(manifest) != expected:
            raise ValueError('原安装包版本不符')
        listing = json.loads(manifest)
        setup = z.read('windows_setup.py')
        if setup.count(expected.encode()) != 1 or len(z.namelist()) != len(set(z.namelist())):
            raise ValueError('安装程序或文件清单异常')
        if set(z.namelist()) != set(listing) | {'manifest.json','windows_setup.py','安装并检查.cmd'}:
            raise ValueError('发现清单外文件')
        for name, fingerprint in listing.items():
            if digest(z.read(name)) != fingerprint:
                raise ValueError('源文件校验失败: '+name)
        updates = assets(folder)
        for name in ('scripts/print_restore.py','scripts/print_tools.py','references/print_restore.md'):
            updates[ROOT+name] = (HERE/Path(name).name).read_bytes()
        guide = z.read('project/AGENTS.md')
        if HINT.encode() in guide or any(k in listing and digest(v)!=listing[k] for k,v in updates.items()):
            raise ValueError('原包中已有不同的修复工具或已经集成')
        updates['project/AGENTS.md'] = guide + HINT.encode()
        listing.update({k:digest(v) for k,v in updates.items()})
        raw = json.dumps(listing,sort_keys=True).encode('ascii')
        updates['manifest.json'] = raw
        updates['windows_setup.py'] = setup.replace(expected.encode(), digest(raw).encode())
        with ZipFile(output,'x',ZIP_DEFLATED) as dest:
            for name in z.namelist():
                if name not in updates:
                    dest.writestr(name,z.read(name),compress_type=ZIP_STORED if name.startswith('wheels/') else ZIP_DEFLATED)
            for name,data in updates.items():
                dest.writestr(name,data)
    return digest(raw)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('station',type=Path)
    parser.add_argument('manifest_sha256')
    parser.add_argument('assets',type=Path, help='art/fidelity .bin + .param, ncnn.whl')
    parser.add_argument('output',type=Path)
    args = parser.parse_args()
    print(build(args.station,args.manifest_sha256,args.assets,args.output))
