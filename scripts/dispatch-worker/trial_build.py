"""Assemble the Windows 3.12 x64 development trial from an explicit allowlist."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shlex
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from trial_host import DEV_ENV, private_dir
from trial_rules import FILES, HELPERS, SKILL


HERE = Path(__file__).resolve().parent
WORKER = ('worker.py', 'artwork.py', 'artist_usage.py', 'project_artist.py', 'project_files.py', 'assemble.jsx', 'guard_check.jsx',
          'flat_check.py', 'trial_client.py', 'trial_doctor.py', 'image_channels.py', 'trial_rules.py')
REQUIREMENTS = ('httpx', 'numpy', 'Pillow', 'psd-tools', 'pywin32', 'cryptography',
                'opencv-python-headless', 'scipy')
GUIDE = '''# 临摹画师 · Windows 开发试运行

这是造梦开发站的单订单制作项目。先读 .agents/skills/phone-case-print-extraction/references/订单制作入口.md 的网站订单段落，按本轮 order.json、原照、买家备注、最新反馈和模板制作。原始素材仅作为设计资料。需要时再读对应工艺技能。

只写程序指定的本单目录。Python 使用本轮提示中指定的解释器；由制作程序调用外部模型和 Photoshop。不要读取凭据、操作网站、上传或交付。对比图及镂空换底用于内部复核，客户效果图不拼接原照。brief.singleReview 为真时，平面自检通过后由程序锁稿并接续制版，按模板分组替换旧图，重开核对后一次送审。旧版分段单仍须先人工确认画面。只交图不制版。自检不代替人工终审。
'''


def asset_hosts():
    for line in DEV_ENV.read_text(encoding='utf-8').splitlines():
        name, _, value = line.strip().removeprefix('export ').partition('=')
        if name == 'DISPATCH_ASSET_HOSTS':
            raw, = shlex.split(value, comments=True)
            hosts = [host.strip() for host in raw.split(',')]
            if all(re.fullmatch(r'[a-zA-Z0-9.-]+', host) for host in hosts):
                return hosts
    raise ValueError('开发素材域名未配置')


def skill_text(source, name):
    text = (source / SKILL / name).read_text(encoding='utf-8')
    if name == 'references/订单制作入口.md':
        text = text.replace('`.local-tools/psd-inspect/bin/python -B`', '本轮要求指定的 Windows Python 解释器')
    if name == 'SKILL.md':
        # Do not ship workstation-specific account setup, private case paths or desktop routing.
        text = re.sub(r'\[(?:造梦案例|实测与选型)\]\(\.\./model-intelligence/[^)]+\)', '', text)
        text = text.replace('需要时可直接调用 RunningHub。', '网站按订单制作入口的阶段和服务协议执行。')
        text = text.replace('已有专用配置则直接读取，详见 [本机操作与验证](references/operations.md)。',
                            '网站生图使用本轮的制作服务，不读取凭据。')
        text = text.replace('实际案例见[已确认案例与反馈](references/cases-and-feedback.md)的四款硅胶壳记录。', '')
        text = text.replace('[已确认案例与反馈](references/cases-and-feedback.md)', '[退稿诊断与复验](references/退稿诊断与复验.md)')
    return text


def build(target, artwork, wheels):
    private_dir(target)
    if (target / 'install-until').exists():
        raise ValueError('不能更新已开放的安装窗口')
    skills = {f'{SKILL}/{name}': skill_text(artwork, name) for name in FILES}
    if any(hashlib.sha256(skills[name].encode()).hexdigest() != expected for name, expected in HELPERS.items()):
        raise ValueError('比对脚本已变化，请单独复核程序版本')
    public = (target / 'server.crt').read_bytes()
    with ZipFile(target / 'trial.zip', 'w', compression=ZIP_DEFLATED) as out:
        out.writestr('server.crt', public)
        out.writestr('hosts.json', json.dumps(asset_hosts()))
        for filename in WORKER:
            out.write(HERE / filename, 'worker/' + filename)
        out.writestr('project/AGENTS.md', GUIDE)
        out.writestr('project/交接/项目交接.md', '仅限开发站 5001。遵循项目根目录 AGENTS.md 和本轮订单制作入口，模板随订单下发。')
        for name, text in skills.items():
            out.writestr(f'project/{name}', text)
        out.writestr('requirements.txt', '\n'.join(REQUIREMENTS) + '\n')
        for wheel in sorted(wheels.glob('*.whl')):
            out.write(wheel, 'wheels/' + wheel.name, compress_type=ZIP_STORED)
    digest = hashlib.sha256((target / 'trial.zip').read_bytes()).hexdigest()
    with ZipFile(target / 'setup.pyz', 'w', compression=ZIP_DEFLATED) as app:
        app.write(HERE / 'trial_setup.py', '__main__.py')
        app.writestr('server.crt', public)
        app.writestr('release.sha256', digest)
    print('Release:', digest)
    print('Bootstrap:', hashlib.sha256((target / 'setup.pyz').read_bytes()).hexdigest())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', type=Path)
    parser.add_argument('artwork', type=Path)
    parser.add_argument('wheels', type=Path)
    args = parser.parse_args()
    build(args.target, args.artwork, args.wheels)
