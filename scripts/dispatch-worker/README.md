# Mac 彩绘派单制作

Mac 登录会话负责制作，网站负责筛选订单、持有租约和记录审稿状态。默认领取标准材质的 24 小时单，后台可分别开放 9 小时和 3 小时单，设置接单时段和未完成单数。工作时段限制新领取，已领取的任务继续制作。并发默认一单，Photoshop 操作串行。管理员在网站通过后才向买家交付。

## 本机准备

使用有 Adobe Photoshop 的已登录 macOS 用户。当前彩绘项目的 Python 环境已经包含 Pillow、NumPy、psd-tools 和 httpx。在新 Mac 上使用 Python 3.9 或以上创建独立虚拟环境并安装这些库。终端首次调用 Photoshop 时，需要在「系统设置 → 隐私与安全性 → 自动化」允许当前运行程序控制 Photoshop。

在「钥匙串访问」的登录钥匙串中核对以下普通密码。账户为当前 Mac 用户名，可用环境变量 `DISPATCH_KEYCHAIN_ACCOUNT` 指定。钥匙串条目 `zaomeng.dispatch.worker` 保存网站配置的同一份 `DISPATCH_WORKER_TOKEN`。另外两个条目 `visual-design.niuyoude.image-api`、`visual-design.runninghub.api` 分别用于临摹和识图。仅在前台运行时也可通过进程环境设置网站令牌。

在此脚本目录使用项目 Python 运行历史样单检测。它回放以往的 AI 结果，真实调用 Photoshop 重开 PSD，通过本机 HTTP 核对三个附件、返修与失败写回。临时目录由命令打印，历史源文件只读。

```sh
PYTHON="$HOME/Documents/ChatGPT/彩绘提取/.local-tools/psd-inspect/bin/python"
"$PYTHON" -Bu smoke.py
```

## 启动和停止

设置站点来源与站点对应的**精确** OSS 下载域名。后者可从该环境的订单素材 HTTPS 地址或 OSS Bucket 配置取得，只写主机名。工作时段为上海时间，支持跨午夜；两个时间相同表示全天。运行前先在网站配置自动画师、服务令牌及允许接单的范围。开发调试使用本地预览及隔离数据库。

```sh
export DISPATCH_SITE_URL=http://localhost:5001
export DISPATCH_ASSET_HOSTS='替换为订单素材的实际OSS主机名'
export DISPATCH_WORK_HOURS=09:00-21:00
export DISPATCH_CONCURRENCY=1
"$PYTHON" -Bu worker.py --doctor
"$PYTHON" -Bu worker.py
```

`--doctor` 仅检查本机依赖、钥匙串和 Photoshop 连接。前台进程按 Ctrl-C 后停止领取、完成当前任务。需要单次处理时用 `--once`，这会实际领取当前站点的一单。

需要开机登录后常驻时，在计划使用的 Mac 用户会话执行安装。安装会立刻启动并按网站开关接单。

```sh
"$PYTHON" -B service.py install --site "$DISPATCH_SITE_URL" --asset-host "$DISPATCH_ASSET_HOSTS" --hours 09:00-21:00 --concurrency 1
"$PYTHON" -B service.py status
"$PYTHON" -B service.py uninstall
```

安装时多个 OSS 主机分别传 `--asset-host`。停用前可先在网站停接新单，再等已领取单完成。日志及工作稿在 `~/Library/Application Support/ZaomengDispatch/`。工作稿保存原照、校正图、提示词、实际生成尺寸与用量、分区图层、PSD、重开效果、内部对照以及视觉审稿回执。卸载保留工作稿。只向指定的站点回传审稿文件。

## 制作与人工处理

程序使用固定模型接口和本地 Photoshop 脚本，按照片和工厂模板识别各区、校正透视、请求 2K 临摹、分离底色与图案，镂空单另做白墨参考通道和三色换底检查。模板提供画布、ppi、色彩模式、位深、ICC 和排版参考。模板中的旧示例图案留在只读参考中。缺模板时按实拍比例做审稿规格。返修引用上一版效果、PSD 合成图、图层清单和反馈标注。

遇到无法判定的刀模、复杂半透墨、缺失参考、未达 2K 的模型回图或 PSD 结构检查失败，会保留本轮文件并向网站回传具体处理原因。网站的重试会建立新一轮，原有素材与草稿保留。已出完整文件但画面有疑点或自动视觉审稿服务暂不可用时，效果、分层 PSD 与对照一起进入私有审稿页，附具体待核项。机器审查结果供管理员审稿，工厂打样和色材透光率需实物确认。

## 用 Codex 彩绘项目制作

为制作服务配置 `DISPATCH_CODEX_PROJECT`（彩绘提取项目的绝对路径）和 `DISPATCH_CODEX_BIN`（已登录的本机 Codex 可执行文件），并设置并发为 1。使用安装脚本时可传入 `--codex-project`、`--codex-bin` 和可选的 `--codex-no-proxy`。配置仅在服务启动时读取。每个制作步骤都会从这个项目启动独立的 Codex 工作会话，按当前项目技能制作；订单文件、上一版 PSD、效果图和审核员标注放在该次任务的专属目录。全局经验在彩绘项目维护，单款原稿和反馈按订单传递。

Codex 用 PNG 图层、位置、底色与白墨通道描述制版方案。制作服务负责调用 Photoshop 保存并重开分层 PSD，将重开的图交回 Codex 检查。需要临摹时，Codex 可以提交本单参考图和提示词，由服务发起项目的 2K 图像编辑。审核通过后网站才对买家交付。
