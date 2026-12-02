"""Offline network/provider replay with real historical art and real Photoshop."""
import functools
import json
import tempfile
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw
from psd_tools import PSDImage

from artwork import PLAN, Manual, produce, raster
from worker import Site, download, run_job, working_now

ARCHIVE = Path.home()/"Documents/ChatGPT/彩绘提取/视觉设计/outputs/造梦接单_20261202/K2185发财暴富"


class ArchivedModels:
    def vision(self,instruction,brief,images):
        if instruction == PLAN:
            return {"panels":[{"source":0,"quad":[221,142,320,913,740,846,646,110],"box":[0,0,1000,1000],"name":"整面印刷","detail":"保留文字、烟花与小羊","background":[0,255,0]}],"ratio":1004/2067,"notes":"历史回放，规格参考"}
        assert any("新版重开" in label for label,_ in images)
        if brief.get("revision"):
            assert any("返修标注截图" in label for label,_ in images)
        if "previousLayers" in brief:
            assert any("上一版 PSD" in label for label,_ in images)
        return {"pass":False,"summary":"回放示例有字形待核，供管理员审稿"}

    def edit(self,refs,prompt,size,work,n):
        if "此次返修意见" in prompt:
            assert len(refs) == (3 if "上一版同区" in prompt else 2)
            assert "圈线" in prompt and refs[-1].getpixel((1,1))[:3] == (255,0,0)
        return raster(ARCHIVE/"生成/整面_原始生成.png")


def main():
    root = Path(tempfile.mkdtemp(prefix="dispatch-ps-smoke-"))
    results, uploads, inputs = [], [], {"/photo":ARCHIVE/"原照.png"}
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):
            pass
        def do_GET(self):
            if self.path == "/redirect":
                self.send_response(302); self.send_header("Location","http://127.0.0.2:81/blocked"); self.end_headers(); return
            data = inputs[self.path].read_bytes()
            self.send_response(200); self.end_headers(); self.wfile.write(data)
        def do_POST(self):
            assert self.headers["Authorization"]=="Bearer test-only"
            length = int(self.headers["Content-Length"])
            body = self.rfile.read(length)
            if "multipart" in self.headers["Content-Type"]:
                import email
                from email.policy import default
                msg = email.message_from_bytes(("Content-Type: "+self.headers["Content-Type"]+"\r\n\r\n").encode()+body,policy=default)
                fields={part.get_param("name",header="content-disposition"):part.get_payload(decode=True) for part in msg.iter_parts()}
                kind=fields["kind"].decode()
                assert fields["jobId"]==b"offline" and len(fields["file"])>500
                uploads.append(kind)
                out={"key":"fixture/"+kind}
            else:
                data=json.loads(body);results.append(data);out={}
            self.send_response(200); self.end_headers(); self.wfile.write(json.dumps(out).encode())
    server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    addr=f"http://127.0.0.1:{server.server_port}"
    queue=Site(addr,"test-only",[])
    try:
        download(addr+"/redirect",root/"blocked",queue.origin,queue.hosts,1200)
        raise AssertionError("redirect escaped origin")
    except Manual:
        pass
    assert working_now("22:00-05:00",datetime(2026,1,1,1,30)) and not working_now("22:00-05:00",datetime(2026,1,1,8,30))
    job={"order":{"deliveryHours":24,"sourceImageUrl":addr+"/photo","title":"历史回放","hollow":True},"jobId":"offline","lease":"offline-lease","attempt":1}
    with patch("worker.produce",functools.partial(produce,models=ArchivedModels())):
        annotation = root/"annotation.png"
        marked = Image.new("RGB",(60,60),"white")
        ImageDraw.Draw(marked).rectangle((0,0,28,28), outline="red", width=4)
        marked.save(annotation)
        inputs["/annotation"] = annotation
        job.update(revisionNote="首轮失败后，按标注重做",revisionAttachments=[{"url":addr+"/annotation"}])
        run_job(queue,job,root)
        assert results[-1]["action"]=="submit", (root,results[-1])
        assert results[-1]["checks"]["requiresVisualAttention"] is True
        assert uploads==["effect","psd","comparison"]
        draft = next(root.glob("*/draft.psd"))
        assert PSDImage.open(draft).width==995
        with Image.open(draft.parent/"effect.png") as effect:
            effect.thumbnail((500,500))
            effect.save(root/"old-preview.webp")
        inputs.update({"/old-effect":root/"old-preview.webp","/old-psd":draft})
        job["order"]["deliveryHours"]=3
        job.update(revisionNote="保留上一版图案与文字",previousEffectUrl=addr+"/old-effect",previousPsdUrl=addr+"/old-psd")
        run_job(queue,job,root)
        assert results[-1]["action"]=="submit",(root,results[-1])
        assert len(uploads)==6
        job.pop("previousEffectUrl")
        run_job(queue,job,root)
        assert results[-1]["action"]=="fail" and "返修缺少" in results[-1]["reason"] and len(uploads)==6
    server.shutdown()
    print(json.dumps({"work":str(root),"submissions":2,"files":6,"photoshop":True,"failureRecorded":True},ensure_ascii=False))


if __name__=="__main__":
    main()
