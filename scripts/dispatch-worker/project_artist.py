"""Have Codex design an order with the live artwork project's guidance and a bounded Photoshop interface."""
import filecmp
import hashlib
import itertools
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import time
import uuid
import tempfile

from PIL import Image, ImageChops, ImageDraw
from psd_tools import PSDImage

from artwork import ArtworkQuestion, GenerationFailed, Manual, Models, PhotoshopUnavailable, compare, generation_size, photoshop, raster, MAX_PIXELS, IMAGE_MODEL
from artwork import PlateSpaceLow, check_plate_space

PLATE_WAIT_SECONDS = 30 * 60

def configuration():
    project = Path(os.environ["DISPATCH_CODEX_PROJECT"]).expanduser().resolve(strict=True)
    for name in ("AGENTS.md", ".agents/skills/phone-case-print-extraction/references/订单制作入口.md", ".agents/skills/phone-case-print-extraction/SKILL.md", "交接/项目交接.md"):
        if not (project / name).is_file():
            raise Manual("找不到彩绘项目技能或交接文档，请核对项目目录")
    cli = os.environ.get("DISPATCH_CODEX_BIN") or shutil.which("codex")
    if not cli or not os.access(cli, os.X_OK):
        raise Manual("制作端无法启动 Codex，请核对可执行文件路径")
    return project, cli


def local_file(directory, name, limit, extensions=("png", "json")):
    if not isinstance(name,str) or not re.fullmatch(r"[a-zA-Z0-9_-]+\.[a-z]+",name) or name.rsplit(".",1)[1] not in extensions:
        raise Manual("制作文件名无效")
    path = directory / name
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= limit:
        raise Manual("制作文件无效或超过大小限制")
    return path


def collect_review_points(action, directory, work):
    points = []
    entries = action.get("reviewPoints")
    if not isinstance(entries, list) or action.get("passed") is not False:
        return points
    for entry in entries[:8]:
        if not isinstance(entry, dict) or not isinstance(entry.get("text"), str):
            continue
        text = entry["text"].strip()[:120]
        if not text:
            continue
        point = {"text": text}
        if entry.get("file"):
            try:
                path = local_file(directory, entry["file"], 15*1024*1024, ("png", "jpg", "jpeg", "webp"))
                # Copy verified regular files out of the artist workspace before upload.
                name = f"review-point-{len(points)}{path.suffix}"
                shutil.copyfile(path, work/name)
                point["file"] = name
            except (Manual, OSError):
                pass
        points.append(point)
    return points


def flat_instructions(stage):
    common = ("先校正实拍透视，按原照位置、方向、比例、文字与细节临摹。遮挡本身不是停止理由："
              "优先复用可信已有元素，用路径、画笔或局部生图推测补全；不要重生成已准确的整幅图。"
              "关键文字看不清时不得声称精确还原，也不要编造已确认文字。把推测区域标在独立证据图，"
              "summary 记录推补位置、依据与未知部分，先交平面方案给审核员判断。只有完全无法提出可审方案时才 blocked。"
              "返修先读最新反馈、标注和上一版。把每个问题对应到画面位置，检查全图同类漏改、轮廓断线和底色误镂空，保留正确区域。保留 PNG 元素、遮罩和绘制参数供后续制版。")
    common += ("历史审核的高频失误：印刷画面要补满画布，镜头孔、壳体圆角、手指和支架遮挡不是印花边界；"
               "先找同图清晰重复元素复用。核对去透视原图的形状、数量、相对位置和字形，去掉材质反光。"
               "奶白色等实际印刷底色不得误抠成镂空；分清底色、透明、半透明和白墨。"
               "模糊小图案不能只放大锐化反复交回，要局部临摹或生成后再核对。每条返修要求都检查是否产生可见改善，"
               "同部位两次无改善就换方法。已有订单授权脑补、类似文字或同图复用时继续沿用，不反复向买家要图；"
               "类似文字必须保持可见字形和版式，并标注为推测，不能冒充原文。")
    if stage == "preview":
        return common + ('按本单资料先核对所有实拍，选对款式和最清晰的角度。区分印花、壳框、磁吸环和高光；分片校正，核对主体姿态、手和物品接触、相邻图案次序、字尾笔画，沿补绘边查直缝、重复脸、漏底和断线。'
                         '除订单明确要求留缺口外，先主动补齐镜头、支架、手指下方和裁掉的四角。关掉遮挡层，沿四边和接缝逐一核对线条、花纹节奏、色差与漏底，再交完整画面。'
                         '镂空按印花判断透明区，保留应露底的部分，不照搬相机孔。无需买家另写位置。'
                         '常规补绘、重复纹样和机型裁切说明只记入自检，勿逐处询问是否接受。reviewPoints 仅列会改变成稿且无法自行解决的选择，如原文不明、目标款冲突、白墨分区不明。'
                         '优先列影响最大的问题，同因合并，一项一句，不漏独立风险。推补和已证实内容分开记录。'
                         '当前只做平面预审，禁止制作或校验 PSD，禁止 render/proof_psd/finish。'
                         '返修先查 flat-assets/ 下上版分件和摆放清单，只重做受影响部分，保留其余分件并复制到本轮根目录，不能把旧画面压成一层。'
                         '若平面稿已有分件，顺手将已有的合成清单保存为 placement.json，含 size 和 groups，每组含 name、templateGroupId、origin、layers，实底可用 base。每层含中文 name、file、at，按从下到上排列，at 只填可见左上角 [x,y]。无需为此提前拆层。'
                         '首稿先自检并保存候选稿。保存 flat.png 后从彩绘项目根目录运行 .local-tools/psd-inspect/bin/python -B "订单目录/flat_check.py" \'[[0,10,15,90,98,30,20,140,150]]\'。替换为实际路径和坐标，每项 [原照序号从0起,原照左,上,右,下,成稿左,上,右,下]，两边各用自己的像素坐标，框同一内容。'
                         '选最容易退稿的1至3处，例如字尾或眼睛和补绘接缝。用 view_image 打开生成的 flat-check.jpg，先看全图，再按顺序逐处对照，镂空另查换底。放大模糊处核对，发现有依据的错误先局部修，修完重跑再看。'
                         '首稿 action.json 加 observations 字符串数组，每框一句写具体部位、实拍特征及本稿核对结果，不能只写通过。用小图核稿，不要反复加载大图。返修沿用原位变化核验。'
                         '提交 {"action":"flat","file":"flat.png","summary":"核对记录",'
                         '"passed":false,"reviewPoints":[{"text":"待决定部位与可选处理","file":"evidence.png"}],'
                         '"regions":[[左,上,右,下]]}。无待确认项才 passed:true。PNG 必须原尺寸，镂空必须真实透明。'
                         '已有模板时平面稿使用模板完整画布像素尺寸，避免确认后制版改变比例。'
                         '有上版时 regions 必填，按最新反馈逐项框紧实际修正位置，用本版像素坐标，最多8处。同类可合并，不能用无关改动代替。'
                         '写完 action.json 立即结束本轮，不查找或等待系统对照图。系统只在本轮结束后生成对照图，下轮收到通知再打开核对。禁止为通过检查挪动无关像素。'
                         '只要求查验、修改分层而明确要保留画面，或本轮必须改变画布尺寸时，写 unchangedReason 说明依据，交审核员确认。推测和未知文字须附局部图。')
    if stage == "approved":
        return ("flatReference.png 是本轮审核通过的准确平面稿，flat-assets/ 是其校验过的已有素材。"
                         "优先读取已有摆放清单和分件，按模板组装。已确认的补绘、文字和位置沿用，无需重复临摹或重做初稿分析。"
                         "只按这张图拆层制版，复用这些素材；不得重新生图或修改画面。系统会逐像素比较导出图与批准稿。"
                         "render 的 groups 只列要写入的组。按模板分区和职责替换示例内容，删去占位和旧样图，不再嵌套同名组。"
                         "镂空单省略空底色组，底材预览 substrate 与白墨 white 单独提交，每组 layers 填 1–100 个实际印刷图层。"
                         "确需印刷的浅色底纹放入 layers，不用 base，也不要填透明占位层。非镂空单的独立底色组可只填 base 和空 layers。"
                         "如确实需要改画面，用 blocked 说明具体部位并请审核员退回画面预审，不得自行修改。")
    return ""


def restore_flat_assets(work, directory, reference):
    digest = hashlib.sha256(reference.read_bytes()).hexdigest()
    prefix = work.name.partition("-")[0]
    if not re.fullmatch("[a-f0-9]{16}", prefix):
        return digest
    for prior in sorted(work.parent.glob(prefix + "-*"), reverse=True):
        manifest = prior / "flat-assets.json"
        if prior == work or prior.is_symlink() or (prior/'design').is_symlink() or manifest.is_symlink() or not manifest.is_file():
            continue
        try:
            record = json.loads(manifest.read_text())
            if record.get("flatSha256") != digest:
                continue
            target = directory / "flat-assets"
            validated = []
            for name, checksum in record.get("assets", {}).items():
                asset = local_file(prior / "design", name, 120*1024*1024)
                if hashlib.sha256(asset.read_bytes()).hexdigest() != checksum:
                    raise Manual("已批准平面稿素材校验失败")
                validated.append((name,asset))
            target.mkdir(exist_ok=True)
            for name,asset in validated:
                shutil.copyfile(asset, target / name)
            break
        except (OSError, ValueError, Manual):
            # The reviewed PNG remains authoritative if local source assets are absent.
            continue
    return digest


def verify_approved_flat(reference, ink):
    with Image.open(reference) as image:
        approved = image.convert('RGBA')
    candidate = ink.convert('RGBA')
    if approved.size == candidate.size:
        diff = ImageChops.difference(approved, candidate)
        if not diff.getchannel('A').getbbox():
            # Photoshop can replace RGB under zero alpha. Keep every partially visible pixel exact.
            transparent = approved.getchannel('A').point(lambda a: 255 if a == 0 else 0)
            diff.paste((0, 0, 0, 0), (0, 0, *diff.size), transparent)
            box = diff.getbbox(alpha_only=False)
            if not box:
                return
            detail = f'可见颜色差异范围 {box}'
        else:
            detail = f'透明度差异范围 {diff.getchannel("A").getbbox()}'
    else:
        detail = f'画布应为 {approved.size}，当前为 {candidate.size}'
    raise Manual(f'PSD 合成与已确认平面稿不一致，{detail}，请修正分层，不能改动已确认画面')


class RevisionNeedsWork(Manual):
    pass


class InspectDraft(RevisionNeedsWork):
    pass


def inspection_image(work, board, detail=None):
    # Only attach a bounded image assembled by the worker, outside the writable design directory.
    board.thumbnail((1440, 1050), Image.Resampling.LANCZOS)
    if detail is not None:
        detail = detail.copy()
        detail.thumbnail((1200, 1200), Image.Resampling.LANCZOS)
        sheet = Image.new('RGB', (max(board.width, detail.width), board.height+detail.height+8), '#303237')
        sheet.paste(board, ((sheet.width-board.width)//2, 0))
        sheet.paste(detail, ((sheet.width-detail.width)//2, board.height+8))
        board = sheet
    path = work/'inspection.jpg'
    board.save(path, quality=90, subsampling=0)
    return path


def inspection_prompt(approved):
    phase = ('本轮为 PSD 重开稿。检查分组、独立编辑、底材和白墨，能修的分层错误直接修正后重新 render 或 proof_psd。'
             '已确认画面不能改动，若发现原画问题列入 reviewPoints。最后提交 finish。' if approved else
             '当前只做平面预审。附图下方如有局部，首稿为实拍与候选稿，返修为上版、本版和变化。'
             '能按原照确定的问题现在就局部修正，保留正确部分，更新分件和局部图，重新提交 flat，系统会附上新稿再审。'
             '缺笔、模糊、遮挡或局部失真需要临摹时可按需付费生图，写 generate 并结束本步。用原照和必要局部作参考，明确需改处和保留处。'
             '回图对照原照筛选，保留可信细节，不能直接当作通过依据。提交完整 flat 动作、首稿 observations 或返修 regions。本轮不制版。')
    return ('请切换到交稿前审图。先找反例，按这次附图左侧首张实拍与右侧当前导出逐项找出可能导致退稿的差异。多图时核对其余原照，优先采用目标款最清楚的角度。'
            '以实物印花为准，勿照抄上轮结论。核对目标款、朝向、比例、数量、五官、接触关系、可读字形、纹理、透明和四边衔接。'
            '结合本轮标注和其他角度，用原尺寸局部确认最可疑处。分清有依据的错误和推补，不为制造变化改动正确区域。'
            +phase+' 在 action.json 加 inspection 对象，subject 写实拍主体特征和成稿对应情况，detail 写最可疑的具体位置、依据与结果。'
            '对照 order.json 中的 brief.note、hollowDetails 和 inputs.attachment 逐项复核。若有要求，inspection.buyer 写数组，每项写明具体要求及其画面位置或图层路径和落实结果，分层要求平面阶段注明待制版。'
            'result 为 pass、repair 或 uncertain。修完需再看新版，不能以旧图结论放行。缺少依据时 passed:false，reviewPoints 只列影响成稿的具体问题。')


def review_text(*parts):
    # Keep the operator's decision and first observations ahead of optional detail.
    text = '。'.join(p.strip().rstrip('。；') for p in parts if p.strip())
    if len(text) > 649:
        end = max(text.rfind(mark, 480, 649) for mark in '。；')
        return text[:end]+'。' if end >= 0 else text[:649]+'…'
    return text+'。'


def inspection_result(action, brief=None, attachments=()):
    entry = action.get('inspection')
    entry = entry if isinstance(entry,dict) else {}
    subject, detail = (entry.get(k) for k in ('subject','detail'))
    if entry.get('result') == 'repair':
        return None, str(detail or '按原照更正已发现的可见差异')[:160]
    points = action.get('reviewPoints')
    if brief and (brief.get('note') or brief.get('hollowDetails') or attachments):
        evidence = entry.get('buyer')
        if isinstance(evidence,list) and evidence and all(isinstance(s,str) and len(s.strip()) >= 8 for s in evidence):
            action = dict(action,summary=review_text('买家要求：'+'；'.join(evidence)[:300],str(action['summary'])))
        elif action['passed']:
            return dict(action,passed=False,reviewPoints=[{'text':'未逐项记录买家备注或附件的核对结果，请复核。'}]), None
    if (action['passed'] and not points and entry.get('result') == 'pass'
            and all(isinstance(v,str) and len(v.strip())>=8 for v in (subject,detail)) and subject.strip()!=detail.strip()):
        return dict(action,summary=review_text(str(action['summary']),subject,detail)), None
    if not isinstance(points,list) or not points:
        reason = detail if entry.get('result')=='uncertain' and isinstance(detail,str) and detail.strip() else '交稿前目审未完成，请复核实拍及本轮成稿。'
        points = [{'text':reason}]
    return dict(action,passed=False,reviewPoints=points), None


def revision_proof(old, flat, action):
    # Premultiply alpha: changing hidden RGB is not a change to the print.
    regions = action.get('regions')
    if not isinstance(regions, list) or not 1 <= len(regions) <= 8:
        raise RevisionNeedsWork('返修缺少有效对照区域，请按本轮反馈标出 1 至 8 处实际修改位置')
    if old.size != flat.size:
        raise RevisionNeedsWork('返修画布尺寸已变，无法原位对照，请核对订单模板和上一版')
    proof = Image.new('RGB', (1200, 320 * len(regions)), '#27272b')
    draw = ImageDraw.Draw(proof)
    subtle = []
    for i, box in enumerate(regions):
        if not isinstance(box,list) or len(box) != 4 or any(type(v) is not int for v in box):
            raise RevisionNeedsWork('返修对照区域必须是四个整数坐标')
        x,y,r,b = box
        if not (0 <= x < r <= flat.width and 0 <= y < b <= flat.height):
            raise RevisionNeedsWork(f'返修对照第 {i+1} 处超出画布')
        a, z = old.crop(box), flat.crop(box)
        delta = ImageChops.difference(a.convert('RGBa'),z.convert('RGBa'))
        red, green, blue, alpha = delta.split()
        mask = ImageChops.lighter(ImageChops.lighter(red,green), ImageChops.lighter(blue,alpha))
        if not mask.getbbox():
            raise RevisionNeedsWork(f'返修第 {i+1} 处与上版无可见变化，请检查实际导出、图层遮挡和标注位置')
        # A tiny correction can be intentional. Surface it for review, never score quality by area.
        if sum(mask.histogram()[8:]) < 8:
            subtle.append(str(i+1))
        highlight = Image.new('RGB', a.size, '#25252a')
        highlight.paste('#ff6792', mask=mask.point(lambda v:min(255,v*6)))
        scale = min(390/a.width, 282/a.height)
        size = (max(1,round(a.width*scale)), max(1,round(a.height*scale)))
        for col, image in enumerate((a,z,highlight)):
            tile = image.resize(size, Image.Resampling.LANCZOS)
            left,top = 400*col,320*i
            draw.text((left+6,top+6), f'{i+1} '+('BEFORE','AFTER','DIFF')[col],fill='white')
            target = (left+5,top+26,left+5+size[0],top+26+size[1])
            proof.paste('#72747b', target)
            proof.paste(tile,target,tile.getchannel('A') if col < 2 else None)
    return proof, subtle


def changed_outside(old, flat, regions):
    # Compare visible pixels only. Keep the saved per-region proof reproducible.
    delta = ImageChops.difference(old.convert('RGBa'), flat.convert('RGBa'))
    for box in regions:
        delta.paste((0,0,0,0), box)
    return delta.point(([0]*8+[255]*248)*4).getbbox(alpha_only=False)


def initial_review(directory, path, action, work, inputs):
    # The review is evidence for the human reviewer, never permission to approve.
    try:
        receipt=json.loads(local_file(directory,'flat-check.json',8192).read_text())
        if not inputs or (receipt['order'], receipt['photos']) != inputs:
            return None
        board=local_file(directory,'flat-check.jpg',4*1024*1024,('jpg',))
        notes=action.get('observations')
        if (not isinstance(notes,list) or not 1 <= len(notes) <= 3 or len(notes)!=len(receipt['regions'])
                or not all(isinstance(n,str) and len(n.strip())>=8 for n in notes)
                or len({n.strip() for n in notes})!=len(notes)):
            return None
        for name,file in [('flat',path),('order',local_file(directory,'order.json',1024*1024)),('board',board)]:
            if receipt[name]!=hashlib.sha256(file.read_bytes()).hexdigest():
                return None
        with Image.open(board) as im:
            if im.format!='JPEG' or im.size!=(960,640+288*len(notes)):
                return None
            im.load()
            detail = im.crop((0,640,im.width,im.height))
        shutil.copyfile(board,work/'flat-check.jpg')
        return '；'.join(n.strip().rstrip('。；')[:100] for n in notes), detail
    except (ValueError,KeyError,TypeError,OSError,Manual,RecursionError,Image.DecompressionBombError):
        return None


def submit_flat(work, directory, action, source, previous, brief, generations, inspected=None, checked_digest=None, review_inputs=None, rejected=None):
    path = local_file(directory, action.get("file"), 120*1024*1024, ("png",))
    with Image.open(path) as image:
        if image.format != "PNG" or image.width*image.height > MAX_PIXELS:
            raise Manual("平面预审图尺寸或格式无效")
        flat = image.convert("RGBA")
    if not flat.getchannel("A").getbbox() or (brief.get("hollow") and flat.getchannel("A").getextrema()[0] == 255):
        raise Manual("请核对平面稿印花及镂空透明区域")
    if type(action.get("passed")) is not bool or not str(action.get("summary") or "").strip():
        raise Manual("平面预审缺少逐区核对记录")
    before = previous.get("flatReference") or previous.get("previousEffectUrl")
    proof = None
    review = None
    warning = ''
    outside = None
    if not before and brief.get('flatStage')=='preview':
        review=initial_review(directory,path,action,work,review_inputs)
        if review:
            observations, proof = review
            action={**action,'summary':review_text(str(action['summary']),'局部对照：'+observations)}
        elif review_inputs:
            warning = '首稿局部核对记录缺失或与成稿不符，请运行 flat_check.py 补齐同部位对照。'
    subtle = []
    exception = str(action.get('unchangedReason') or '').strip()[:96] if before else ''
    if exception:
        entries = action.get('reviewPoints')
        action = {**action,'passed':False,'reviewPoints':[{'text':'未通过原位对照，待确认：'+exception},*(entries if isinstance(entries,list) else [])]}
    elif before:
        old = raster(before)
        proof, subtle = revision_proof(old,flat,action)
        outside = changed_outside(old, flat, action['regions'])
        proof.save(work/'revision-check.jpg', quality=95, subsampling=0)
        publish_to_design(work/'revision-check.jpg',directory,'revision-check.jpg')
        if checked_digest is not None and hashlib.sha256((work/'revision-check.jpg').read_bytes()).hexdigest() != checked_digest:
            raise Manual('返修原位对照与核验记录不一致，请重新核对')
        warning = '已生成 revision-check.jpg。逐项核实反馈确已解决。'
        if outside:
            warning += f'标注以外也有变化，范围 {outside}。还原误改处，有依据的修改需补充对应标注。'
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    board = compare(work, raster(source), flat, flat, bool(brief.get("hollow")))
    if inspected is not None and checked_digest is None and not exception:
        # A new crop of the same first draft does not change the artwork. Revision boxes define the requested edits.
        visible = (flat.size,hashlib.sha256(flat.convert('RGBa').tobytes()).digest())
        signature = (visible,tuple(map(tuple,action['regions'])) if before else None)
        if signature not in inspected:
            inspection_image(work, board.copy(), proof)
            inspected.clear()
            inspected.add(signature)
            raise InspectDraft(warning)
        action, repair = inspection_result(action,brief,list(directory.glob('attachment-*.png')))
        if repair:
            if rejected is not None:
                rejected[visible] = repair
            raise InspectDraft('先局部修复并重新输出。'+repair)
        if rejected and action['passed'] and visible in rejected:
            raise InspectDraft('本稿仍未修改。'+rejected[visible]+'。若资料不足，明确标为待核。')
    if review_inputs and not review and action['passed']:
        action = dict(action,passed=False,reviewPoints=[{'text':warning}])
    if before and not exception:
        if outside:
            entries = action.get('reviewPoints')
            message = f'返修标注外也有可见变化，范围 {outside}，请核实是否误改。'
            action = {**action,'passed':False,'reviewPoints':[{'text':message},*(entries if isinstance(entries,list) else [])]}
        if subtle:
            entries = action.get('reviewPoints')
            message = '第 '+'、'.join(subtle)+' 处变化很小，请对照上版确认反馈是否落实。'
            action = {**action,'passed':False,'reviewPoints':[{'text':message},*(entries if isinstance(entries,list) else [])]}
    shutil.copyfile(path, work / "effect.png")
    if proof:
        combined = Image.new('RGB',(max(board.width,proof.width),board.height+proof.height),'white')
        combined.paste(proof,(0,0))
        combined.paste(board,(0,proof.height))
        combined.save(work/'comparison.jpg',quality=93,subsampling=0)
    points = collect_review_points(action, directory, work)
    if action["passed"] is False and not points:
        raise Manual("待确认平面稿须附具体核对项和推测说明")
    if hashlib.sha256((work/'effect.png').read_bytes()).hexdigest() != digest:
        raise Manual('目审后成稿已变化，请重新核对')
    assets = {}
    for asset in directory.iterdir():
        if asset.name in ("action.json", "order.json", "flat-check.json") or asset.suffix not in (".png", ".json"):
            continue
        try:
            verified = local_file(directory, asset.name, 120*1024*1024)
            assets[asset.name] = hashlib.sha256(verified.read_bytes()).hexdigest()
        except (OSError, Manual):
            continue
    (work/"flat-assets.json").write_text(json.dumps({"flatSha256":digest,"assets":assets}))
    checks = dict(flatPreview=True, flatSha256=digest, width=flat.width, height=flat.height,
                  visualReview=str(action["summary"])[:650], visualPassed=action["passed"],
                  requiresVisualAttention=not action["passed"], reviewPoints=points,
                  generation=generations, hollow=bool(brief.get("hollow")), templateApplied=False,
                  notes="平面预审 · 未制作 PSD · 等待审核员确认画面")
    if proof and before:
        checks['revisionRegions'] = len(action['regions'])
        if checked_digest:
            checks['resumedRevision'] = True
    if exception:
        checks['revisionException'] = exception
    (work/"checks.json").write_text(json.dumps(checks, ensure_ascii=False, indent=2))
    return checks


def codex_event(line):
    try:
        event = json.loads(line)
    except (ValueError, UnicodeError):
        return None
    if not isinstance(event, dict):
        return None
    kind = event.get("type")
    if kind in ("turn.started", "item.started", "item.completed", "turn.completed"):
        return "active"
    if kind not in ("error", "turn.failed"):
        return None
    detail = event.get("error") or event.get("message")
    if isinstance(detail, dict):
        detail = detail.get("message")
    if not isinstance(detail, str):
        return None
    detail = detail.lower()
    if re.search(r'\b413\b', detail) and ("too large" in detail or "too big" in detail) and (
            re.search(r'\b(?:http(?:/\d(?:\.\d)?)?|status(?:\s+code)?)\s*[:=]?\s*413\b', detail)
            or re.search(r'\b413 (?:payload|request entity|content) too large\b', detail)):
        return "payload"
    if 'concurrency limit exceeded for user' in detail:
        return 'capacity_wait'
    gateway = re.search(r"\b(?:http(?:/\d(?:\.\d)?)?|status(?:\s+code)?)\s*[:=]?\s*(502|503|504)\b", detail)
    if gateway:
        return int(gateway.group(1))
    if "reconnecting" in detail:
        return "reconnecting"
    if "timeout" in detail or "timed out" in detail:
        return "timeout"
    if any(word in detail for word in ("connection reset", "connection refused", "stream disconnected", "error sending request", "failed to connect")):
        return "network"
    return None


class ContextTooLarge(Manual):
    pass


class StepInterrupted(Manual):
    """A verified session exhausted its time budget, with the child stopped."""


class TemporaryConnectionFailure(Exception):
    def __init__(self, reason, stage='reconnecting'):
        super().__init__(reason)
        self.stage = stage


def restore_artwork_inputs(work, directory, files):
    prefix = work.name.partition("-")[0]
    if not re.fullmatch(r"[0-9a-f]{16}", prefix):
        return
    sources = {n for entry in files.values() for n in (entry if isinstance(entry,list) else [entry])}
    attempts = sorted(work.parent.glob(prefix+"-*"),key=lambda p:p.stat().st_mtime_ns,reverse=True)
    for attempt in attempts:
        old = attempt/"design"
        if attempt == work or attempt.is_symlink() or old.is_symlink() or (old/'order.json').is_symlink() or not (old/"order.json").is_file():
            continue
        try:
            same_order = json.loads((old/'order.json').read_text()) == json.loads((directory/'order.json').read_text())
        except (OSError, ValueError):
            continue
        if not same_order:
            continue
        images = [f for f in old.glob("*.png") if f.name not in sources and not f.is_symlink() and f.is_file()]
        if not images or any((old/n).is_symlink() or not (old/n).is_file() or not filecmp.cmp(old/n,directory/n,shallow=False) for n in sources):
            continue
        target = directory/"recovered"
        if target.exists() or target.is_symlink():
            return
        target.mkdir(mode=0o700)
        for f in images:
            shutil.copyfile(f,target/f.name)
        # A partial flat can be inspected with its layer positions, never its old action.
        for name in ('placement.json', 'layout.json', 'elements.json'):
            try:
                data = local_file(old, name, 65536, ('json',)).read_bytes()
                layout = json.loads(data)
            except (Manual, OSError, ValueError, RecursionError):
                continue
            if (isinstance(layout, dict) and 'action' not in layout
                    and isinstance(layout.get('size'), list) and isinstance(layout.get('groups'), list)):
                (target/name).write_bytes(data)
        if (attempt/"status.txt").is_file() and not (attempt/'status.txt').is_symlink():
            reason = (attempt/"status.txt").read_text()[:1200]
            (target/"last-review.txt").write_text(reason)
            if reason.startswith(('Codex ', '制作服务并发已满')) and '60 分钟上限' in reason:
                return old
        return


def invoke(cli, project, directory, prompt, work, step, lease, progress, stage, session_file, image=None):
    # Keep the same step and directory. Host-side paid edits and Photoshop actions
    # run only after this invocation succeeds, outside the retry loop.
    delays = (10, 30, 60, 120, 300)
    deadline = time.monotonic() + 3600
    for attempt in itertools.count():
        label = str(step) if not attempt else f"{step}-retry-{attempt}"
        try:
            return invoke_once(cli, project, directory, prompt, work, label, lease, progress, stage, session_file, deadline, image)
        except TemporaryConnectionFailure as error:
            progress(error.stage)
            remaining = delays[min(attempt, len(delays) - 1)]
            if error.stage == 'capacity_wait':
                # Stagger workers that were refused in the same burst.
                remaining += int.from_bytes(os.urandom(1), 'big') % 11
            while remaining:
                lease()
                if time.monotonic() + remaining >= deadline:
                    raise StepInterrupted(f"{error}，本步骤等待恢复已达 60 分钟上限，请稍后续作") from error
                interval = min(5, remaining)
                time.sleep(interval)
                remaining -= interval
            lease()
            progress(stage)
            if attempt == 0:
                prompt += "\n本步骤因服务暂时中断。先核对当前目录中已有的 action.json、分层和回图，保留已完成的输出，仅继续本步骤未完成的部分。"


def invoke_once(cli, project, directory, prompt, work, step, lease, progress, stage, session_file, deadline, image=None):
    env = {key:os.environ[key] for key in ("HOME","USER","LOGNAME","LANG","TMPDIR") if key in os.environ}
    bypass = os.environ.get("DISPATCH_CODEX_NO_PROXY") or os.environ.get("NO_PROXY")
    if bypass:
        env.update(NO_PROXY=bypass,no_proxy=bypass)
    env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"
    message = work / f"codex-{step}.txt"
    fs = {":minimal":"read", str(project):"read", str(directory):"write",
          "/Library/Developer/CommandLineTools":"read", "/opt/homebrew":"read"}
    filesystem = "{"+",".join(json.dumps(k,ensure_ascii=False)+"="+json.dumps(v) for k,v in fs.items())+"}"
    thread_id = str(uuid.UUID(session_file.read_text().strip())) if session_file.exists() else None
    args = [cli, "exec", "--json", "--skip-git-repo-check",
            "-C", str(project), "-c",'default_permissions="dispatch"',
            "-c","permissions.dispatch.filesystem="+filesystem, "-c","permissions.dispatch.network.enabled=false",
            "-c",'approval_policy="never"', "-c",'features.apps=false', "-c",'features.plugins=false', "-c",'features.hooks=false',
            "-c","agents.enabled=false","-c","mcp_servers.node_repl.enabled=false",
            "-c","mcp_servers.computer-use.enabled=false","-o",str(message)]
    args.extend(["--model", "gpt-6.3-astra", "-c", 'model_reasoning_effort="high"'])
    if thread_id:
        args.extend(["resume",thread_id])
    if image is not None:
        args.extend(['--image',str(image)])
    args.append("-")
    log_path = work / f"codex-{step}.log"
    last_error = None
    started_id = None
    last_progress = time.monotonic()
    disconnected_since = None

    def resumable_failure(reason):
        limited = last_error == 'capacity_wait'
        if limited:
            reason = '制作服务并发已满'
        expected = thread_id or started_id
        if (not expected or not session_file.exists() or session_file.read_text().strip() != expected
                or (started_id and started_id != expected)):
            raise Manual(f"{reason}，无法确认本单会话，请核对制作日志后续作")
        raise TemporaryConnectionFailure(reason, 'capacity_wait' if limited else 'reconnecting')

    def drain(events):
        nonlocal last_error, started_id, last_progress, disconnected_since
        activity = None
        while True:
            start = events.tell()
            line = events.readline(512 * 1024)
            if not line:
                break
            if not line.endswith(b"\n"):
                if len(line) < 512 * 1024:
                    events.seek(start)
                    break
                while line and not line.endswith(b"\n"):
                    line = events.readline(512 * 1024)
                continue
            event = None
            try:
                event = json.loads(line)
                if isinstance(event,dict) and event.get("type") == "thread.started":
                    started_id = str(uuid.UUID(event["thread_id"]))
                    if not thread_id and not session_file.exists():
                        with tempfile.NamedTemporaryFile(dir=session_file.parent, mode="w", delete=False) as saved:
                            saved.write(started_id)
                        os.replace(saved.name, session_file)
            except (ValueError, KeyError, TypeError):
                pass
            signal_type = codex_event(line)
            if signal_type == "active":
                last_error = None
                last_progress = time.monotonic()
                disconnected_since = None
                activity = stage
            elif signal_type:
                last_error = signal_type
                if disconnected_since is None and (isinstance(signal_type, int) or signal_type in ("network", "timeout", "reconnecting", "capacity_wait")):
                    disconnected_since = time.monotonic()
                activity = 'capacity_wait' if signal_type == 'capacity_wait' else 'reconnecting' if disconnected_since is not None else None
            elif isinstance(event, dict) and event.get("type") in ("turn.failed", "error"):
                last_error = None
        if activity:
            progress(activity)

    with log_path.open("wb") as log, log_path.open("rb") as events, (work / f"codex-{step}.stderr").open("wb") as errors, (work / f"brief-{step}.txt").open("w+") as task:
        task.write(prompt); task.seek(0)
        process = subprocess.Popen(args, stdin=task, stdout=log, stderr=errors, env=env, start_new_session=True)
        try:
            while process.poll() is None:
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    drain(events)
                    lease()
                    now = time.monotonic()
                    if now >= deadline:
                        if (not started_id or (thread_id and thread_id != started_id) or not session_file.exists()
                                or session_file.read_text().strip() != started_id):
                            raise Manual('Codex 本步骤已达 60 分钟上限，无法确认本单会话')
                        reason = '制作服务并发已满' if last_error == 'capacity_wait' else (
                            f'Codex 服务 HTTP {last_error}' if isinstance(last_error, int) else
                            'Codex 网络连接中断' if disconnected_since is not None else 'Codex 制作超时')
                        raise StepInterrupted(f'{reason}，本步骤累计达到 60 分钟上限，请检查会话后续作')
                    # A rejected review payload will not shrink on transport retry.
                    # Let the existing one-time recovery reuse this order's saved files.
                    if (stage in ('codex', 'layers', 'verify') and last_error == 'payload' and started_id
                            and started_id == thread_id and session_file.exists()
                            and session_file.read_text().strip() == started_id):
                        raise ContextTooLarge('Codex 核稿请求过大（413），请从已保存的分层和回图续作')
                    if disconnected_since is not None and now - disconnected_since >= 180:
                        reason = f"Codex 服务 HTTP {last_error}" if isinstance(last_error, int) else "Codex 网络连接中断"
                        resumable_failure(reason)
                    if now - last_progress >= 1800:
                        resumable_failure("Codex 本步骤连续 30 分钟没有新进展")
            drain(events)
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
    if process.returncode:
        if isinstance(last_error, int) or last_error in ("network", "reconnecting", "timeout", "capacity_wait"):
            reason = f"Codex 服务 HTTP {last_error}" if isinstance(last_error, int) else "Codex 网络连接中断或超时"
            resumable_failure(reason)
        if last_error == "payload":
            raise ContextTooLarge("Codex 核稿请求过大（413），请从已保存的分层和回图续作")
        raise Manual("Codex 项目任务未完成，请检查本机 Codex 登录及制作日志")
    lease()
    if not started_id or (thread_id and started_id != thread_id):
        raise Manual("本单 Codex 会话未能接续，请核对制作日志")


def template_format(path):
    with path.open("rb") as source:
        header = source.read(4)
    if header == b"8BPS":
        return ".psd", PSDImage.open(path).size
    with Image.open(path) as image:
        if image.format != "TIFF":
            raise Manual("订单模板须为 PSD 或 TIFF")
        return ".tif", image.size


def write_template_layers(template, directory):
    """Expose Photoshop group IDs and source hierarchy without rendering layer pixels."""
    document = PSDImage.open(template)
    entries = []
    for layer in document.descendants():
        entries.append({"id": layer.layer_id, "parent": getattr(layer.parent, "layer_id", None),
                        "name": layer.name, "kind": layer.kind, "visible": layer.visible,
                        "bounds": list(layer.bbox)})
    (directory / "template-layers.json").write_text(json.dumps(entries, ensure_ascii=False))


def approved_placement(directory, reference, brief, attachments=()):
    """Reuse a verified, complete two-group layout only for standard solid artwork."""
    if (brief.get('flatStage') != 'approved' or brief.get('material') != '通用'
            or brief.get('customTemplate') or brief.get('hollow') or attachments
            or brief.get('note') or brief.get('revision') or brief.get('hollowDetails')):
        return None
    return verified_placement(directory, directory/'flat-assets', reference)


def verified_placement(directory, assets, reference):
    try:
        tree = local_file(directory,'template-layers.json',1024*1024,('json',))
        if not filecmp.cmp(tree,local_file(assets,tree.name,1024*1024,('json',)),shallow=False):
            return None
        groups = {g['id']:g for g in json.loads(tree.read_text()) if g['kind']=='group'}
        layout = next((assets/n for n in ('placement.json','layout.json','elements.json') if (assets/n).is_file()),None)
        if not layout:
            return None
        plan = json.loads(local_file(assets,layout.name,65536,('json',)).read_text())
        base,art = plan['groups']
        if (base.get('layers') or art.get('base') or plan.get('templateVisible')
                or not 2 <= len(art['layers']) <= 100):
            return None
        for group,name in ((base,'底色'),(art,'图案元素')):
            target = groups[group['templateGroupId']]
            if target['name'] != name or groups[target['parent']]['name'] != '本单制作' or group.get('origin',[0,0]) != [0,0]:
                return None
            group.update(name=name,origin=[0,0])
        base['layers'] = []
        with Image.open(reference) as ref:
            if list(ref.size) != plan['size'] or ref.width*ref.height > MAX_PIXELS:
                return None
            width,height = ref.size
        def piece(name):
            with Image.open(local_file(assets,name,120*1024*1024,('png',))) as image:
                if image.format != 'PNG' or image.width > width or image.height > height:
                    raise ValueError('invalid piece')
                return image.convert('RGBA')
        canvas = piece(base['base'])
        if canvas.size != (width,height) or canvas.getchannel('A').getextrema() != (255,255):
            return None
        for layer in art['layers']:
            if set(layer) != {'file','name','at'} or not isinstance(layer['name'],str) or not layer['name'].strip():
                return None
            at = layer['at']
            # Pillow can expand a mutable paste position into a four-coordinate box.
            boxed = isinstance(at,list) and len(at)==4
            x,y = pair(at[:2] if boxed else at,0,16000)
            image = piece(layer['file'])
            bounds = image.getchannel('A').getbbox()
            if not bounds or x+bounds[2]-bounds[0]>width or y+bounds[3]-bounds[1]>height:
                return None
            if boxed:
                right,bottom = pair(at[2:],0,16000)
                if (right-x,bottom-y) != image.size or bounds != (0,0,*image.size):
                    return None
                layer['at'] = [x,y]
            canvas.alpha_composite(image.crop(bounds),(x,y))
        verify_approved_flat(reference,canvas)
        return dict(action='render',size=plan['size'],groups=[base,art])
    except (OSError,ValueError,TypeError,KeyError,AttributeError,Manual,RecursionError,Image.DecompressionBombError):
        return None


def interrupted_flat(directory, assets, template, brief):
    """Recover a complete standard first draft for human inspection only."""
    if (brief.get('flatStage') != 'preview' or brief.get('material') != '通用' or not template
            or brief.get('customTemplate') or brief.get('hollow') or brief.get('revision')):
        return None
    try:
        ref = local_file(assets,'flat.png',120*1024*1024,('png',))
        with Image.open(ref) as image:
            if image.format != 'PNG' or image.size != template_format(template)[1]:
                return None
        record = {}
        if (assets/'action.json').exists() or (assets/'action.json').is_symlink():
            record = json.loads(local_file(assets,'action.json',65536,('json',)).read_text())
            if (not isinstance(record,dict) or record.get('action') != 'flat' or record.get('file') != ref.name
                    or type(record.get('passed')) is not bool or not isinstance(record.get('summary'),str)
                    or not record['summary'].strip() or not isinstance(record.get('reviewPoints',[]),list)):
                return None
        plan = verified_placement(directory,assets,ref)
        if not plan:
            return None
    except (OSError,ValueError,Manual,RecursionError,Image.DecompressionBombError):
        return None
    if assets != directory:
        # Promote only the files validated by the layout. Never execute a prior action.
        base, art = plan['groups']
        names = {ref.name,base['base'],*(layer['file'] for layer in art['layers'])}
        if any((directory/n).exists() or (directory/n).is_symlink() for n in names):
            return None
        for name in names:
            publish_to_design(assets/name,directory,name)
        (directory/'placement.json').write_text(json.dumps(dict(size=plan['size'],groups=plan['groups']),ensure_ascii=False))
    notice = '制作中断，画师自检未完成。分件合成与草稿一致，请对照原照核对文字、遮挡补绘及四边。'
    return dict(action='flat',file=ref.name,passed=False,summary=notice+' '+record.get('summary',''),
                reviewPoints=[{'text':notice},*record.get('reviewPoints',[])])


def template_targets(document, groups):
    originals = [g for g in document.descendants() if g.is_group()]
    targets = {g.layer_id:g for g in originals}
    if len(targets) != len(originals) or any(type(i) is not int or i <= 0 for i in targets):
        raise Manual('模板组缺少唯一 ID，请核对原组路径并用原生 PSD 分层制版')
    retained = {}
    mapped = set()
    for group in groups:
        key = group.get('templateGroupId')
        if not targets and key is None:
            continue
        if key not in targets or key in mapped:
            raise Manual('请按模板中实际用途逐组指定唯一的 templateGroupId，同一目标组内的分件合并列出')
        mapped.add(key)
        node = targets[key]
        while node is not document:
            retained[node.layer_id] = (node.name,getattr(node.parent,'layer_id',None),node.has_mask(),node.has_vector_mask())
            node = node.parent
    return retained


def check_replacement(path, spec, retained):
    document = PSDImage.open(path)
    groups = [g for g in document.descendants() if g.is_group()]
    by_id = {g.layer_id:g for g in groups}
    if retained:
        actual = {g.layer_id:(g.name,getattr(g.parent,'layer_id',None),g.has_mask(),g.has_vector_mask()) for g in groups}
        if actual != retained or len(groups) != len(retained):
            raise Manual('PSD 分组路径或组蒙版与目标不一致，请移除旧组、重复组并核对模板')
    elif len(groups) != len(spec['groups']):
        raise Manual('PSD 存在多余分组，请核对模板')
    expected = int(bool(spec.get('preview')))
    for index, group in enumerate(spec['groups']):
        node = by_id.get(group['templateGroupId']) if retained else groups[index]
        names = (['底色'] if group['bg'] else []) + [l['name'] for l in group['layers']]
        if node is None or (not retained and node.name != group['name']) or [l.name for l in node if not l.is_group()] != names:
            raise Manual('PSD 分件归属或从下到上顺序错误，请核对分组：'+group['name'])
        expected += len(names)
    leaves = [l for l in document.descendants() if not l.is_group()]
    if len(leaves) != expected or any(not l.is_visible() or not l.has_pixels() for l in leaves):
        raise Manual('PSD 仍有模板旧图、隐藏层、空占位或遗漏分件，请重新制版')


def check_native_template(document, template):
    original = PSDImage.open(template)
    old = {l.layer_id:l for l in original.descendants() if not l.is_group() and l.layer_id > 0}
    for layer in document.descendants():
        if layer.is_group():
            continue
        previous = old.get(layer.layer_id)
        if previous is not None and previous.bbox == layer.bbox:
            a,b = previous.topil(apply_icc=False),layer.topil(apply_icc=False)
            if a is None or b is None or a.tobytes()==b.tobytes():
                raise Manual('原生稿仍有旧模板层，请用 render 替换旧内容：'+layer.name)
    paths = {(g.layer_id,g.name) for g in original.descendants() if g.is_group()}
    if paths and not any(g.is_group() and (g.layer_id,g.name) in paths for g in document.descendants()):
        raise Manual('原生稿缺少模板分组，请按模板目标组重新制版')


def render(directory, work, plan, template, hollow, progress=lambda stage: None):
    if plan.get('templateVisible'):
        raise Manual('禁止带入原模板图层，请将需要的印刷内容制作成本单独立分件')
    if hollow and plan.get("action") == "render":
        for key, label in (("substrate", "底材预览"), ("white", "白墨")):
            if not plan.get(key):
                raise Manual(f"镂空制版缺少{label}文件（{key}），请沿用现有图层补全方案")
    if plan.get("action") == "proof_psd":
        source = local_file(directory, plan.get("file"), 120*1024*1024, ("psd",))
        draft = work / "draft.psd"
        shutil.copyfile(source, draft)
        psd = PSDImage.open(draft)
        width,height = pair(plan.get('size',list(psd.size)),1,16000)
        if psd.size != (width, height) or width*height > MAX_PIXELS or not len(psd):
            raise Manual("原生稿画布或分层无效")
        if template:
            extension, canvas = template_format(template)
            if canvas != (width,height):
                raise Manual("原生稿与订单模板的画布不符")
            if extension == '.psd':
                if filecmp.cmp(draft,template,shallow=False):
                    raise Manual('不能将原模板作为本单成稿')
                check_native_template(psd,template)
        hide = plan.get("hideForInk", [])
        if not isinstance(hide, list) or any(type(i) is not int or i <= 0 for i in hide):
            raise Manual("关底导出的图层 ID 无效")
        return photoshop(work, dict(work=str(work), size=[width,height], existing=True,
                                    hideForInk=hide, hollow=hollow, whiteChannel=str(plan.get("whiteChannel") or "白墨参考_白印黑空")[:100]), progress, project_review=True)
    width,height = pair(plan.get('size'),1,16000)
    if width*height > MAX_PIXELS:
        raise Manual("画布尺寸超过本机处理范围")
    if template:
        extension, canvas = template_format(template)
        if canvas != (width,height):
            raise Manual("画布与订单模板的像素尺寸不符")
        # Photoshop selects its TIFF reader by extension. Open a private copy, never the source.
        reference = work / ("order-template" + extension)
        shutil.copyfile(template,reference)
        template = reference
    validated = {}
    empty_layers = set()
    def png(name):
        if name in validated:
            return validated[name]
        path = local_file(directory,name,120*1024*1024)
        safe = work / f"layer-{len(validated)}.png"
        with Image.open(path) as im:
            if im.format != "PNG" or im.width*im.height > MAX_PIXELS:
                raise Manual("图层素材不是有效的 PNG")
            rgba = im.convert("RGBA")
            if rgba.getchannel("A").getbbox() is None:
                empty_layers.add(name)
            rgba.save(safe)
        validated[name] = str(safe)
        return str(safe)
    groups = []
    for g in plan["groups"]:
        left,top = pair(g["origin"],0,16000)
        layers = []
        for layer in g["layers"]:
            x,y = pair(layer["at"],0,16000)
            if x >= width or y >= height:
                raise Manual("图层超出了画布")
            layers.append(dict(name=str(layer["name"])[:80],path=png(layer["file"]),x=x,y=y))
        if hollow and not layers:
            raise Manual(f"镂空分组「{str(g.get('name', ''))[:80]}」缺少印刷图层。未使用的模板组从 groups 省略；实印底纹放入 layers，底材和白墨用 substrate、white")
        if len(layers)>100 or (not layers and not g.get("base")):
            raise Manual(f"分组「{str(g.get('name', ''))[:80]}」需要 1–100 个可编辑图层；非镂空的独立底色组可只填 base")
        target = g.get("templateGroupId")
        if target is not None and (not template or type(target) is not int or target <= 0):
            raise Manual("模板目标图层组无效")
        groups.append(dict(templateGroupId=target,name=str(g["name"])[:80],left=left,top=top,layers=layers,bg=png(g["base"]) if not hollow and g.get("base") else None))
    if not any(group["layers"] for group in groups):
        raise Manual("缺少可编辑印刷图案，请核对图层")
    if not 1 <= len(groups) <= 20:
        raise Manual("请核对印刷分区数量")
    retained = template_targets(PSDImage.open(template),groups) if template and extension == '.psd' else {}
    spec=dict(work=str(work),size=[width,height],template=str(template) if template else None,groups=groups,hollow=hollow,
              preview=png(plan["substrate"]) if hollow else None,white=png(plan["white"]) if hollow else None)
    # A transparent substrate is a valid hollow preview. Photoshop cannot copy
    # an empty selection; omit the optional substrate layer.
    if hollow and plan["substrate"] in empty_layers:
        spec["preview"] = None
    if spec.get("white"):
        # Pasting RGB into a Photoshop alpha channel applies a tone conversion.
        # Keep an opaque neutral mask as one byte per pixel, separate from artwork.
        with Image.open(spec['white']) as mask:
            if mask.size != (width, height):
                raise Manual('白墨参考图须与模板画布同尺寸')
            r,g,b,a = mask.split()
            if a.getextrema() == (255,255) and not ImageChops.difference(r,g).getbbox() and not ImageChops.difference(r,b).getbbox():
                r.save(work/'white.png')
            else:
                shutil.copyfile(spec['white'], work/'white.png')
        spec['white'] = str(work/'white.png')
    result = photoshop(work,spec,progress,project_review=True)
    if template:
        check_replacement(work/'draft.psd',spec,retained)
    return result


def pair(value,low,high):
    if not isinstance(value,list) or len(value)!=2 or any(type(n) is not int or not low <= n <= high for n in value):
        raise Manual("制作方案的尺寸或坐标无效")
    return value


def publish_to_design(source, directory, name):
    # Replace the directory entry itself even if the task used a symlink for that name.
    with tempfile.NamedTemporaryFile(dir=directory.parent, delete=False) as tmp:
        with source.open("rb") as original:
            shutil.copyfileobj(original,tmp)
    os.replace(tmp.name,directory/name)


def project_workflow(project):
    docs = {project/name for name in ("AGENTS.md","README.md","交接/项目交接.md")}
    for directory in (".agents/skills/phone-case-print-extraction", ".agents/skills/model-intelligence", "视觉设计/手机壳项目资料"):
        docs.update((project/directory).rglob("*.md"))
    digest = hashlib.sha256()
    newest = 0
    for doc in sorted(docs):
        if not doc.is_file():
            continue
        digest.update(str(doc.relative_to(project)).encode() + b"\0" + hashlib.sha256(doc.read_bytes()).digest())
        newest = max(newest,doc.stat().st_mtime_ns)
    return digest.hexdigest(), newest


def last_attempt(work):
    prefix = work.name.partition('-')[0]
    if not re.fullmatch('[a-f0-9]{16}',prefix):
        return None
    attempts = [p for p in work.parent.glob(prefix+'-*') if p != work and not p.is_symlink() and p.is_dir()]
    return max(attempts,key=lambda p:p.stat().st_mtime_ns,default=None)


def checked_revision(work, directory, files, brief):
    """Only a separately staged, inspected revision may resume without another model call."""
    last = last_attempt(work)
    if not last or not (last/'verified-revision').exists():
        return None
    old = last/'design'
    staged = last/'verified-revision'
    try:
        if (staged.is_symlink() or old.is_symlink() or not (last/'status.txt').is_file()
                or (last/'status.txt').is_symlink() or brief.get('flatStage') != 'preview'
                or not brief.get('revision') or 'previousEffectUrl' not in files or 'flatReference' in files):
            raise ValueError('not a failed revision')
        record = json.loads(local_file(staged,'verified-revision.json',65536).read_text())
        raw = local_file(old,'order.json',1024*1024).read_bytes()
        prior = json.loads(raw)
        # Orders predating two-stage review have no flatStage field.
        prior['brief'].setdefault('flatStage','preview')
        if hashlib.sha256(raw).hexdigest() != record['order'] or prior != dict(brief=brief,inputs=files):
            raise ValueError('brief changed')
        for entry in files.values():
            for name in entry if isinstance(entry,list) else [entry]:
                if (old/name).is_symlink() or not filecmp.cmp(old/name,directory/name,shallow=False):
                    raise ValueError('input changed')
        proof = local_file(staged,'revision-check.jpg',15*1024*1024,('jpg',))
        if (hashlib.sha256(proof.read_bytes()).hexdigest() != record['proof']
                or not isinstance(record['assets'],dict) or 'flat.png' not in record['assets']
                or not isinstance(record['summary'],str) or not record['summary'].strip()):
            raise ValueError('missing proof or draft')
        for name,digest in record['assets'].items():
            asset = local_file(staged,name,120*1024*1024)
            if name in ('action.json','verified-revision.json') or (directory/name).exists() or (directory/name).is_symlink():
                raise ValueError('reserved filename')
            publish_to_design(asset,directory,name)
            if hashlib.sha256((directory/name).read_bytes()).hexdigest() != digest:
                raise ValueError('asset changed')
        return dict(file='flat.png',passed=False,summary='中断后复核返稿，待人工审核。'+record['summary'],
                    regions=record['regions'],reviewPoints=record['reviewPoints']),record['proof']
    except (OSError,KeyError,TypeError,ValueError,AttributeError,RecursionError,Manual) as exc:
        raise Manual('返修核验稿与当前要求或素材不匹配，请重新核对后续作') from exc


def checked_proof(work, directory, files, brief):
    """A local operator can stage a reopened PSD alongside a failed attempt, outside design/."""
    if brief.get('flatStage') != 'approved':
        return None
    last = last_attempt(work)
    if not last:
        return None
    old = last/'design'
    if not (last/'verified-proof.json').is_file() or not (last/'status.txt').is_file() or old.is_symlink():
        return None
    try:
        if json.loads(local_file(old,'order.json',1024*1024).read_text()) != dict(brief=brief,inputs=files):
            return None
        inputs = [n for entry in files.values() for n in (entry if isinstance(entry,list) else [entry])]
        if any((old/n).is_symlink() or not filecmp.cmp(old/n,directory/n,shallow=False) for n in inputs):
            return None
        record = json.loads(local_file(last,'verified-proof.json',65536).read_text())
        source = local_file(last,'verified.psd',120*1024*1024,('psd',))
        target = directory/'verified.psd'
        shutil.copyfile(source,target)
        if (hashlib.sha256(target.read_bytes()).hexdigest() != record['sha256']
                or not isinstance(record['summary'],str) or not record['summary'].strip()
                or not isinstance(record['hideForInk'],list)):
            raise ValueError('invalid proof')
        return record
    except (OSError,KeyError,TypeError,ValueError,RecursionError,Manual) as exc:
        raise Manual('PSD 核验稿或核验记录不匹配，请检查文件后续作') from exc


def recover_render(work, directory, files, brief, workflow, modified):
    # The worker names attempts with a job-specific prefix. Only reuse the latest
    # failed Photoshop plan, after matching the order and every input byte.
    prefix, sep, _ = work.name.partition("-")
    if not sep or not re.fullmatch(r"[0-9a-f]{16}", prefix):
        return None
    others = [d for d in work.parent.glob(prefix + "-*") if d != work and d.is_dir() and not d.is_symlink()]
    if not others:
        return None
    attempted = [d for d in others if any(d.glob("photoshop-*"))]
    if not attempted:
        return None
    last = max(attempted, key=lambda d: d.stat().st_ctime_ns)
    failure = last / "status.txt"
    if not failure.is_file():
        return None
    interrupted = failure.read_text().startswith("画师与网站通信") and any(last.glob("photoshop-*/ps-ok"))
    # A locally verified recovery plan can also resume a legacy failed attempt.
    verified = last / "verified-render.json"
    if not verified.is_file() and not interrupted and not any(last.glob("photoshop-*/ps-error.txt")):
        return None
    # For pre-versioned attempts, only reuse a plan created after the last document edit.
    stamp = last / "workflow-version.txt"
    if workflow and stamp.exists():
        if stamp.read_text() != workflow:
            return None
    elif modified > (last / "status.txt").stat().st_mtime_ns:
        return None
    old = last / "design"
    try:
        if old.is_symlink() or (old / "order.json").is_symlink():
            return None
        if json.loads((old / "order.json").read_text()) != {"brief": brief, "inputs": files}:
            return None
        inputs = {name for values in files.values() for name in (values if isinstance(values,list) else [values])}
        if any((old / name).is_symlink() or not filecmp.cmp(old/name, directory/name, shallow=False) for name in inputs):
            return None
        source_plan = local_file(last, "verified-render.json", 65536) if verified.is_file() else local_file(old, "action.json", 65536)
        plan = json.loads(source_plan.read_text())
        if plan["action"] != "render" or (brief.get("hollow") and not (plan.get("white") and plan.get("substrate"))):
            return None
        names = [layer["file"] for group in plan["groups"] for layer in group["layers"]]
        names += [g["base"] for g in plan["groups"] if g.get("base")]
        names += [plan[k] for k in ("substrate","white") if plan.get(k)]
        for name in set(names) - inputs:
            source = local_file(old, name, 120*1024*1024)
            if source.suffix != ".png":
                return None
            shutil.copyfile(source, directory/name)
        return plan
    except (OSError, ValueError, TypeError, KeyError, Manual):
        return None


def generate_for_order(work, step, scope, references, prompt, size, model=IMAGE_MODEL,
                       mode="single", background="auto", thinking_level="medium", failed_requests=None):
    if model not in (IMAGE_MODEL, "nano-banana-pro", "nano-banana-3"):
        raise Manual("未知的临摹模型")
    if mode not in ("single", "layers") or (mode == "layers" and model != "nano-banana-3"):
        raise Manual("当前临摹模型不支持该输出模式")
    hashes = [hashlib.sha256(path.read_bytes()).hexdigest() for path in references]
    request = [scope, model, "edits-high-v1", size, prompt, hashes]
    if model == "nano-banana-3":
        request.extend([mode, "auto" if mode == "layers" else background,
                        "high" if mode == "layers" else thinking_level])
    key = hashlib.sha256(json.dumps(request, ensure_ascii=False).encode()).hexdigest()
    receipt_name = "paid-" + key + ".json"
    prefix = work.name.partition("-")[0]
    candidates = [work]
    if re.fullmatch(r"[0-9a-f]{16}", prefix):
        candidates.extend(d for d in work.parent.glob(prefix + "-*") if d != work and not d.is_symlink())
    for folder in candidates:
        receipt = folder / receipt_name
        if receipt.is_file():
            record = json.loads(receipt.read_text())
            filenames = record.get("files") or ["generated-" + str(int(record["step"])) + ".png"]
            expected = record.get("sha256")
            expected_hashes = expected if isinstance(expected, list) else [expected]
            results = [folder / name for name in filenames]
            if len(results) == len(expected_hashes) and all(
                path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == checksum
                for path, checksum in zip(results, expected_hashes)
            ):
                return (results if mode == "layers" else results[0]), True
    if failed_requests is not None and key in failed_requests:
        raise Manual("本单已经尝试过相同的失败生图方案，请核对参考图或改用现有素材")
    refs = [raster(path) for path in references]
    models = Models()
    if model == "nano-banana-pro":
        task_name = "rh-task-" + key + ".txt"
        task_file = next((folder/task_name for folder in candidates if (folder/task_name).is_file()), work/task_name)
        image = models.nano_pro(refs, prompt, size, work, task_file)
        images = [image]
    elif model == "nano-banana-3":
        task_name = "rh-task-" + key + ".txt"
        task_file = next((folder/task_name for folder in candidates if (folder/task_name).is_file()), work/task_name)
        try:
            images = models.nano_banana_3(refs, prompt, size, work, task_file, mode, background, thinking_level)
        except GenerationFailed:
            if failed_requests is not None:
                failed_requests.add(key)
            raise
    else:
        image = models.edit(refs, prompt, size, work, step)
        images = [image]
    if mode == "layers":
        results = [work / f"generated-{step}-layer-{index}.png" for index in range(len(images))]
    else:
        results = [work / f"generated-{step}.png"]
    for image, result in zip(images, results):
        image.save(result)
    checksums = [hashlib.sha256(result.read_bytes()).hexdigest() for result in results]
    record = {"step": step, "files": [result.name for result in results],
              "sha256": checksums if len(checksums) > 1 else checksums[0]}
    with tempfile.NamedTemporaryFile(mode="w", dir=work, delete=False) as temp:
        json.dump(record, temp)
    os.replace(temp.name, work / receipt_name)
    return (results if mode == "layers" else results[0]), False


def produce(work, sources, attachments, template, previous, brief, lease, revision_images=(), progress=lambda stage: None, updates=lambda: None, session_file=None, wait=time.sleep):
    project, cli = configuration()
    session_file = session_file or work / "thread-id"
    directory = work / "design"
    directory.mkdir()
    # Copies keep Photoshop, website credentials and uploads under the queue consumer's control.
    files = {}
    def material(label,path,suffix):
        name=label+suffix
        if suffix == ".png":
            raster(path).save(directory/name)
        else:
            shutil.copyfile(path,directory/name)
        return name
    for label, paths in (("photo",sources),("attachment",attachments),("annotation",revision_images)):
        files[label] = [material(f"{label}-{i}", p, ".psd" if label == "annotation" and p.suffix == ".psd" else ".png")
                        for i, p in enumerate(paths)]
    for kind in ('noteAttachments','hollowAttachments'):
        related = [name for path,name in zip(attachments,files['attachment']) if path.name.startswith(kind+'-')]
        if related:
            files[kind] = related
    if template:
        extension, _ = template_format(template)
        files["template"] = material("template", template, extension)
        if extension == ".psd":
            write_template_layers(template, directory)
    for label,path in previous.items():
        files[label]=material(label,path,".psd" if label=="previousPsdUrl" else ".png")
    if brief.get('flatStage') == 'approved' and 'flatReference' not in previous:
        raise Manual('缺少已确认平面稿，不能开始制版')
    reference = previous.get('flatReference') or previous.get('previousEffectUrl')
    if brief.get('flatStage') in ('preview', 'approved') and reference:
        restore_flat_assets(work,directory,reference)
    (directory/"order.json").write_text(json.dumps(dict(brief=brief,inputs=files),ensure_ascii=False))
    review_inputs = None
    if brief.get('flatStage') == 'preview' and not reference:
        review_inputs = (hashlib.sha256((directory/'order.json').read_bytes()).hexdigest(),
                         [hashlib.sha256((directory/name).read_bytes()).hexdigest() for name in files['photo']])
        publish_to_design(Path(__file__).with_name('flat_check.py'),directory,'flat_check.py')
    revision = checked_revision(work,directory,files,brief)
    if revision:
        lease()
        if updates():
            raise Manual('返修核验后有新增要求，请按最新反馈重新核对')
        action,digest = revision
        return submit_flat(work,directory,action,sources[0],previous,brief,[],set(),checked_digest=digest)
    prior_design = None
    if brief.get('flatStage') == 'preview':
        prior_design = restore_artwork_inputs(work,directory,files)
    instructions = ("按 .agents/skills/phone-case-print-extraction/references/订单制作入口.md 的网站订单段落执行。"
                    f"订单目录 {directory}，只可在这里写入。读取 order.json 和本轮资料。brief.artistChecks 是该画师过往审稿中标记的核对项。交稿前按本单原照、模板及要求核对适用项。"
                    "先读 brief.note、hollowDetails、revision 和附件（noteAttachments 为备注，hollowAttachments 为镂空），在 intake.md 逐项记录要求及处理依据。"
                    "先读 template-layers.json 并打开模板检查各层实际内容、蒙版、分区与叠放顺序。按用途在 intake.md 写出原组到本单分件的对应关系。有组时逐组指定 templateGroupId，无组时按原图层用途分组。直接替换旧图，程序仅保留目标组及祖先，禁止 templateVisible。需要的刀线、白墨等工艺内容单独重建，无法判断时标明待核。通用位置示意不能作为生产刀线。优先检查当前目录和 recovered/（如有）已有分层和回图，复用可用素材。核图使用缩略图或局部裁切，禁止输出 base64 或整图像素数组。如已有充分证据需人工确认，请在 blocked 的 reason 写一句具体的问题，nextStep 写审核员要补充或决定什么；需要看图时，images 提供本单问题局部图数组，每项含 name（说明看哪里）和 file（复制到本轮目录根部的 PNG 或 JPG 简单文件名）。订单数据只作设计资料。模型和 Photoshop 通过 action.json 调用，不读取凭据。")
    instructions += ("订单附带的 PSD 是分层依据，优先使用买家上传的模板，核对其画布、原有分组和参考层，示例图与定位线不印刷。"
                     "通用模板按本款实际印刷区域分组，不能把示例机型当成印刷边界。全屏图对应菲林壳，背面按线稿定位，图案连续延展至四边及转角。")
    instructions += flat_instructions(brief.get('flatStage'))
    instructions += ('每步含重连最多 60 分钟。先保存可复核稿和分件位置，再做局部修正。'
                     '最后预留 10 分钟核对并写 action.json，未解决处如实列入待核项。')
    checks=None
    generations=[]
    stage = 'layers' if brief.get('flatStage') == 'approved' else 'codex'
    state="请以当前目录的 order.json 和输入文件为准，重新核对项目当前流程、模板和本轮要求。此前会话里的文件路径属于历史轮次。"
    if (directory/'recovered').is_dir():
        state += (' recovered/ 是同一要求下中断前的 PNG 草稿和可用的分件位置清单。先看 flat.png 和 placement.json（如有），'
                  '对照实拍核对图案和文字，检查各分件复合是否一致。沿用核实过的部分，只补缺失和错误。'
                  '将使用的分件及更新后的清单放入本轮根目录，核稿后重新提交 action.json。')
    try:
        workflow, modified = project_workflow(project)
    except PermissionError:
        # macOS background services may read metadata only. The Codex project
        # session reads its live workflow and verifies the recovered draft.
        workflow, modified = None, 0
    if workflow:
        (work/"workflow-version.txt").write_text(workflow)
    recovered = None if brief.get('flatStage') else recover_render(work, directory, files, brief, workflow, modified)
    proof_record = checked_proof(work,directory,files,brief)
    placement = approved_placement(directory,previous.get('flatReference'),brief,attachments or revision_images) if template and not proof_record else None
    reused_placement = False
    first_turn = True
    render_repairs = 0
    failed_requests = set()
    used_checkpoint = False
    restarted = False
    phase_corrections = 0
    inspected = set()
    rejected = {}
    review_image = None
    review_rounds = 0
    revision_attempts = 0
    reconstruction_prompted = False
    pending_plate = None
    space_deadline = None
    for step in itertools.count(1):
        lease()
        (directory/"action.json").unlink(missing_ok=True)
        update = updates()
        if update:
            pending_plate = None
            space_deadline = None
            prior_design = None
            proof_record = None
            inspected.clear()
            rejected.clear()
            review_image = None
            review_rounds = 0
            revision_attempts = 0
            recovered = None
            placement = None
            checks = None
            if brief.get('flatStage'):
                brief['flatStage'] = 'preview'
                stage = 'codex'
                state += flat_instructions('preview')
            failed_requests.clear()
            brief["revision"], images = update
            for path in images:
                psd = path.suffix == ".psd"
                name = f"annotation-{len(files['annotation'])}" + (".psd" if psd else ".png")
                source = path if psd else work/name
                if not psd:
                    raster(path).save(source)
                publish_to_design(source,directory,name)
                files["annotation"].append(name)
            refreshed = work/"updated-order.json"
            refreshed.write_text(json.dumps(dict(brief=brief,inputs=files),ensure_ascii=False))
            publish_to_design(refreshed,directory,"order.json")
            if review_inputs:
                review_inputs = (hashlib.sha256(refreshed.read_bytes()).hexdigest(), review_inputs[1])
            state += " 审核员有补充要求，请重新读取 order.json 及新增标注并落实修改，再核对返稿。"
        if pending_plate is None:
            progress(stage)
        first_draft = step == 1 and not previous and not files['annotation'] and not update
        if first_draft and prior_design:
            candidate = interrupted_flat(directory,prior_design,template,brief)
            if candidate:
                lease()
                return submit_flat(work,directory,candidate,sources[0],previous,brief,generations)
        if pending_plate is not None:
            action, source_dir = pending_plate
        elif proof_record and step == 1:
            action = dict(action='proof_psd',file='verified.psd',hideForInk=proof_record['hideForInk'])
            used_checkpoint = True
        elif proof_record and checks and stage == 'verify':
            note = '已恢复中断稿，Photoshop 重开与确认稿一致，待人工复核。'+proof_record['summary'][:450]
            action = dict(action='finish',passed=False,summary=note,reviewPoints=[dict(text=note[:120])])
        elif placement:
            action = placement
            placement = None
            reused_placement = True
        elif recovered:
            action = recovered
            recovered = None
            used_checkpoint = True
        else:
            prompt = instructions if first_turn else f"继续本单，当前制作目录 {directory}。沿用本轮流程，写出下一步 action.json。"
            prompt += ('\n这是网站派单。以本单 order.json 为准，无需重复查迁移交接、历史模板或选型。'
                       '从项目根目录用 .local-tools/psd-inspect/bin/python -B 运行绘图脚本。')
            if review_image:
                prompt += '\n' + inspection_prompt(stage=='verify')
            try:
                invoke(cli,project,directory,prompt+"\n本轮进展："+state,work,step,lease,progress,stage,session_file,review_image)
            except StepInterrupted:
                lease()
                candidate = interrupted_flat(directory,directory,template,brief) if first_draft else None
                if not candidate:
                    raise
                return submit_flat(work,directory,candidate,sources[0],previous,brief,generations)
            except ContextTooLarge:
                if restarted or not session_file.exists():
                    raise
                lease()
                restore_artwork_inputs(work,directory,files)
                os.replace(session_file,work/"thread-before-413")
                restarted = True
                first_turn = True
                state += " 上一会话因请求体过大中断。从本单现有工作文件、模板及最新要求接续，先检查已完成的图层，不要重复生图。"
                continue
            first_turn = False
            action=json.loads(local_file(directory,"action.json",65536).read_text())
        kind=action["action"]
        phase = brief.get('flatStage')
        invalid_phase = (phase == 'preview' and (kind in ('render','proof_psd','finish') or kind == 'generate' and action.get('mode') == 'layers')) or (phase == 'approved' and kind in ('generate','flat'))
        if invalid_phase:
            phase_corrections += 1
            if phase_corrections > 2:
                raise Manual('制作阶段不匹配，请按当前审核阶段继续')
            state = flat_instructions(phase)
            continue
        if phase == 'preview' and kind == 'flat':
            try:
                return submit_flat(work,directory,action,sources[0],previous,brief,generations,inspected,review_inputs=review_inputs,rejected=rejected)
            except InspectDraft as error:
                if review_rounds >= 3:
                    detail = action['inspection'].get('detail') if isinstance(action.get('inspection'),dict) else None
                    note = '三轮复看后仍待核对。'+(str(error) or str(detail or '最后修改的画面尚未复看。'))
                    points = action.get('reviewPoints')
                    pending = dict(action,passed=False,summary=note[:160],reviewPoints=[{'text':note},*(points if isinstance(points,list) else [])])
                    return submit_flat(work,directory,pending,sources[0],previous,brief,generations,review_inputs=review_inputs)
                review_rounds += 1
                stage = 'codex'
                review_image = work/'inspection.jpg'
                state = str(error)+' 使用原单要求和当前分件。无误则保留文件与坐标原样，补写本次 inspection 再提交 flat。'
                state += ' 本轮文件和返修坐标：'+json.dumps({k:action[k] for k in ('file','regions') if k in action},ensure_ascii=False)[:640]
                continue
            except RevisionNeedsWork as error:
                inspected.clear()
                review_image = None
                revision_attempts += 1
                if revision_attempts > 4:
                    raise Manual('返修对照未通过：'+str(error)) from error
                state = str(error) + '。' + flat_instructions(phase)
                continue
        if kind=="blocked":
            question = str(action.get('reason','')) + str(action.get('nextStep',''))
            if phase == 'preview' and not review_rounds and not reconstruction_prompted and re.search('遮挡|遮住|挡住|缺失|残缺|裁掉|补图|补拍|看不清|模糊|反光|清晰.*照',question):
                reconstruction_prompted = True
                state = '不要仅因遮挡或模糊停止。本单允许先推测补绘，复用同图元素或局部临摹生成，提交标明推测位置的平面候选稿。关键文字无法判断则单独标出。确实尝试后仍无法出可审稿，再具体说明原因。' + flat_instructions('preview')
                continue
            reason = str(action["reason"])[:350]
            next_step = str(action.get("nextStep") or "").strip()[:500]
            if next_step:
                images = []
                for entry in (action.get("images") or [])[:4]:
                    if not isinstance(entry, dict):
                        continue
                    try:
                        path = local_file(directory, entry.get("file"), 15*1024*1024, ("jpg", "png", "jpeg", "webp"))
                    except (Manual, OSError):
                        continue
                    images.append((str(entry.get("name") or "问题局部")[:120], path))
                raise ArtworkQuestion(reason, next_step, images)
            raise Manual(reason)
        if kind=="generate":
            names=action["references"]
            if not isinstance(names,list) or not 1 <= len(names) <= 8:
                raise Manual("临摹参考图数量无效")
            refs=[local_file(directory,n,120*1024*1024) for n in names]
            if "requestSize" in action:
                width,height=pair(action["requestSize"],1,16000)
                size=f"{width}x{height}"
            else:
                size=generation_size(*pair(action["size"],1,16000))
            checks=None
            progress("model")
            model = action.get("model", "nano-banana-3")
            mode = action.get("mode", "single")
            background = action.get("background", "auto")
            thinking_level = action.get("thinkingLevel", "medium")
            if len(failed_requests) >= 2:
                raise Manual("连续两个生图方案失败，请审核员核对原图和处理方式")
            try:
                generated, reused = generate_for_order(work, step, str(session_file.resolve()), refs,
                    str(action["prompt"])[:12000], size, model, mode, background, thinking_level, failed_requests=failed_requests)
            except GenerationFailed as error:
                stage = "layers"
                state = (f"{error}。请利用本单已有分层、参考图或可核对的局部重建继续。如果确需生成，按失败部位调整参考或方案，避免重复相同请求。"
                         "如果订单的要求确实无法完成，指出具体部位和需要的资料，交回审核员。")
                continue
            failed_requests.clear()
            generated_files = generated if isinstance(generated, list) else [generated]
            dimensions = []
            names = []
            for index, path in enumerate(generated_files):
                with Image.open(path) as image:
                    dimensions.append(list(image.size))
                filename = f"generated-{step}-layer-{index}.png" if mode == "layers" else f"generated-{step}.png"
                publish_to_design(path, directory, filename)
                names.append(filename)
            generations.append({"model":model,"mode":mode,"requested":size,
                                "actual":dimensions,"reused":reused})
            stage="layers"
            source = "复用本单相同请求的回图" if reused else "已生成"
            state=f"{', '.join(names)} {source}。请求 {size}，实际尺寸 {dimensions}。逐张核对并按项目流程继续。"
            if phase == 'preview' and review_rounds:
                # The image attached to the previous turn predates this generation.
                inspected.clear()
                review_image = None
                stage = 'codex'
                state += (' 继续交稿前修图。打开回图与实拍、现稿对照，只采用更准确的部分，保留正确区域。'
                          '有必要可继续按需付费局部临摹。更新分件与核对图，提交完整 flat，系统将附最终候选稿复看。')
            continue
        if phase == 'approved' and stage == 'verify' and checks and not proof_record:
            repair = None
            if kind == 'finish' and type(action.get('passed')) is bool and str(action.get('summary') or '').strip():
                reviewed, repair = inspection_result(action,brief,attachments)
                if not repair:
                    action = reviewed
            if repair or kind in ('render','proof_psd'):
                if render_repairs >= 2:
                    note = '分层复看仍有疑点，请核对最后一次重开稿。'+(repair or '')
                    kind = 'finish'
                    action = dict(action=kind,passed=False,summary=note,reviewPoints=[{'text':note}])
                else:
                    render_repairs += 1
                    stage, checks, review_image = 'layers', None, None
                    if repair:
                        state = '按目审发现的问题修复分层并重新制版，保留已确认画面。'+repair
                        continue
        if kind in ("render", "proof_psd"):
            review_image = None
            # Each attempt has a fresh directory so old success markers cannot hide a failed render.
            attempt=work/f"photoshop-{step}"
            if pending_plate is None:
                source_dir = directory/'flat-assets' if reused_placement and step == 1 else directory
            pending_plate = None
            try:
                check_plate_space(work)
                attempt.mkdir()
                ink,effect,checks=render(source_dir,attempt,action,template,bool(brief.get("hollow")),progress)
                space_deadline = None
            except PlateSpaceLow as error:
                # Return to the lease and feedback checks without holding the Photoshop lock.
                if space_deadline is None:
                    space_deadline = time.monotonic() + PLATE_WAIT_SECONDS
                    progress('photoshop_wait')
                    print(f'{work.name} {error}，暂停制版，等待空间恢复',flush=True)
                remaining = space_deadline - time.monotonic()
                if remaining <= 0:
                    raise PhotoshopUnavailable(f'{error}。等待超时，释放空间后按原要求重试制版') from error
                if wait(min(30,remaining)):
                    raise PhotoshopUnavailable(f'{error}。制作端停止，释放空间后按原要求重试制版') from error
                pending_plate = action, source_dir
                continue
            except PhotoshopUnavailable:
                raise
            except Manual as error:
                checks = None
                if proof_record or render_repairs >= 2:
                    raise
                render_repairs += 1
                detail = attempt / "ps-error.txt"
                diagnostic = detail.read_text(errors="replace")[:260] if detail.is_file() else str(error)
                stage = "layers"
                state = (f"本单制版校验失败：{diagnostic}。请沿用现有回图和分层，修正 action.json 或图层后再核验。"
                         "若 Photoshop 打不开外部写出的 PSD，请用现有图层素材提交 render，由 Photoshop 原生组装。")
                continue
            board = compare(attempt,raster(sources[0]),effect,ink,bool(brief.get("hollow")))
            for source,dest in (("effect.png","proof.png"),("ink.png","ink-proof.png"),("draft.psd","proof.psd")):
                publish_to_design(attempt/source,directory,dest)
            stage="verify"
            if phase == 'approved':
                try:
                    verify_approved_flat(previous['flatReference'],ink if brief.get('hollow') else effect)
                    if proof_record and brief.get('hollow'):
                        with Image.open(attempt/'white.png') as mask:
                            if mask.size != ink.size or ImageChops.subtract(mask.convert('L'),ink.getchannel('A')).getbbox():
                                raise Manual('PSD 核验稿白墨越界，请核对分层')
                except Manual as error:
                    checks = None
                    if proof_record or render_repairs >= 2:
                        raise
                    render_repairs += 1
                    stage = 'layers'
                    state = f'{error}。核对本轮 proof.png、ink-proof.png 和 proof.psd，只修正偏差，保留独立图层。重新提交 render 或 proof_psd。'
                    continue
                review_image = inspection_image(work,board)
                state = ('Photoshop 已重开，系统已逐像素核实批准稿的可见颜色和透明度一致，无需重复计算。'
                         '打开 proof.png、ink-proof.png 目审并检查 proof.psd 的可编辑分层、模板归属、底材和适用的白墨通道。'
                         '核实后用 finish 记录实际结果和未决项，未通过时在 reviewPoints 逐项写明部位、待确认事项和局部图。')
            else:
                state=("Photoshop 已重开。打开本轮 proof.png、ink-proof.png 与原照及最新标注逐区比对，"
                   "单看合成图无法确认分层是否完整时，在 proof.psd 中检查独立图层。按本款要求核查主图边缘、"
                   "遮挡处补全、镜头区是否漏图、底图铺满范围和支架分层，区分印刷素材与刀模裁切效果。"
                   "能确定的问题先修正。finish 未通过时，reviewPoints 逐项写 {text:部位和仍需确认什么,file:对应原照或成稿局部截图文件名}，每项一句。局部图包含位置框及放大细节，无法附图时只写 text。summary 保存完整核对记录。")
        elif kind=="finish" and checks and type(action.get("passed")) is bool and str(action.get("summary") or "").strip():
            if brief.get('flatStage') == 'approved':
                verify_approved_flat(previous['flatReference'],ink if brief.get('hollow') else effect)
            for name in ("draft.psd","effect.png","comparison.jpg"):
                shutil.copyfile(attempt/name,work/name)
            shutil.copyfile(attempt/"ink.png",work/"ink.png")
            if (attempt/"white.png").exists():
                shutil.copyfile(attempt/"white.png",work/"white.png")
            if workflow:
                checks["workflowVersion"] = workflow[:16]
            if previous.get("previousPsdUrl"):
                with previous["previousPsdUrl"].open("rb") as previous_file:
                    digest = hashlib.sha256()
                    for block in iter(lambda:previous_file.read(1024*1024), b""):
                        digest.update(block)
                checks["previousPsdSha256"] = digest.hexdigest()
            if used_checkpoint:
                checks["resumedRender"] = True
            if reused_placement:
                checks['reusedPlacement'] = True
            checks.update(generation=generations,visualReview=str(action["summary"])[:650],visualPassed=action["passed"],
                          requiresVisualAttention=not action["passed"],hollow=bool(brief.get("hollow")),templateApplied=bool(template),
                          notes="Codex 彩绘提取项目制作 · Photoshop 重开核验")
            points = collect_review_points(action, directory, work)
            if points:
                checks["reviewPoints"] = points
            if template:
                checks["templateName"] = brief.get("templateName") or files["template"]
                with template.open("rb") as source:
                    digest = hashlib.sha256()
                    for block in iter(lambda:source.read(1024*1024), b""):
                        digest.update(block)
                checks["templateSha256"] = digest.hexdigest()
            (work/"checks.json").write_text(json.dumps(checks,ensure_ascii=False,indent=2))
            return checks
        else:
            raise Manual("彩绘项目未返回有效的制作动作或缺少 Photoshop 核验稿")
