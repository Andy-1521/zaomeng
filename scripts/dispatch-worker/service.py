"""Install or remove the user launch agent for the authenticated Mac session."""
import argparse
import os
import plistlib
import subprocess
import sys
from pathlib import Path

LABEL = "com.zaomeng.dispatch-worker"
SUPPORT = Path.home() / "Library/Application Support/ZaomengDispatch"
PLIST = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=["install", "uninstall", "status"])
    parser.add_argument("--site", help="接单站点完整来源，如 https://zaomengai.icu")
    parser.add_argument("--asset-host", action="append", default=[], help="允许下载附件的精确 OSS 域名，可重复")
    parser.add_argument("--hours", default="00:00-00:00", help="上海时间 HH:MM-HH:MM")
    parser.add_argument("--concurrency", type=int, default=1)
    parser.add_argument("--codex-project", type=Path, help="通过此本机 Codex 项目制作")
    parser.add_argument("--codex-bin", type=Path, help="Codex 可执行文件的绝对路径")
    parser.add_argument("--codex-no-proxy", help="制作端直接连接的服务域名")
    args = parser.parse_args()
    domain = "gui/" + str(os.getuid())
    target = domain + "/" + LABEL
    if args.operation == "status":
        return subprocess.run(["/bin/launchctl", "print", target]).returncode
    if args.operation == "uninstall":
        subprocess.run(["/bin/launchctl", "bootout", target], capture_output=True)
        PLIST.unlink(missing_ok=True)
        return 0
    if not args.site or not args.asset_host:
        parser.error("安装需要 --site 和至少一个 --asset-host")
    if not 1 <= args.concurrency <= 8:
        parser.error("并发数须为 1 到 8")
    from worker import Site, working_now
    working_now(args.hours)
    Site(args.site, "local-config-check", args.asset_host).client.close()
    os.umask(0o077)
    SUPPORT.mkdir(parents=True, exist_ok=True)
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    program = [sys.executable, "-Bu", str(Path(__file__).with_name("worker.py").resolve())]
    config = {"Label":LABEL, "ProgramArguments":program,
              "EnvironmentVariables":{"DISPATCH_SITE_URL":args.site,"DISPATCH_ASSET_HOSTS":",".join(args.asset_host),"DISPATCH_WORK_HOURS":args.hours,"DISPATCH_CONCURRENCY":str(args.concurrency)},
              "RunAtLoad":True,"KeepAlive":True,"ThrottleInterval":30,
              "StandardOutPath":str(SUPPORT/"worker.log"),"StandardErrorPath":str(SUPPORT/"worker-errors.log")}
    if args.codex_project:
        from shutil import which
        cli = args.codex_bin or which("codex")
        if not cli or not os.access(cli,os.X_OK) or not (args.codex_project/"AGENTS.md").is_file() or args.concurrency != 1:
            parser.error("请检查彩绘项目路径、Codex 可执行文件和并发数 1")
        config["EnvironmentVariables"].update(DISPATCH_CODEX_PROJECT=str(args.codex_project.resolve()),
                                              DISPATCH_CODEX_BIN=str(Path(cli).resolve()))
        if args.codex_no_proxy:
            config["EnvironmentVariables"]["DISPATCH_CODEX_NO_PROXY"] = args.codex_no_proxy
    with PLIST.open("wb") as handle:
        plistlib.dump(config,handle)
    if subprocess.run(["/bin/launchctl","print",target], capture_output=True).returncode == 0:
        subprocess.run(["/bin/launchctl","bootout",target],check=True)
    subprocess.run(["/bin/launchctl","bootstrap",domain,str(PLIST)],check=True)
    return 0


if __name__=="__main__":
    raise SystemExit(main())
