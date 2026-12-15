# Mac 彩绘派单制作

买家发布后，订单先留在大厅。满三分钟且制作端有空位时，网站才分配画师并建立制作任务。Mac 在线时按 3、9、24 小时的优先级领取，同档按下单时间排序。每个制作线程负责一单，默认 1 单，最多 20 单。画师账号全部忙碌时可复用，同一账号的不同订单仍独立执行。模型请求受上游并发限制，共用 Photoshop 时按单排队。待审核的订单不占制作名额。审核通过后才向买家交付。

## 审稿与续作

首稿用订单内的 `flat_check.py` 把实拍和成稿同一部位放在一起，镂空处换底检查。画师查看全图和 1 至 3 处局部，在 `observations` 里按顺序写明核对结果。交稿时校验本轮订单、原照、成稿和对照图的摘要，缺少记录或还有疑问时提示人工复核。局部对照随审稿图上传。返修时核对上版，标注外的明显变化会提醒审核员。画面确认后再按原稿分层，PSD 仍需终审。

制作程序把实拍、当前候选稿和局部对照随审图请求发给画师。画师用 `inspection` 记录主体和可疑细节。平面制作与复看期间均可按需付费临摹，同一请求复用回图。回图需筛选，合成后重新提交 `flat` 复看。每版需求最多复看三轮，生图请求本身不占复看轮次。确认平面后，程序核对 Photoshop 重开稿与确认稿的可见像素，再附图检查分层。制版最多修正两次。仍有疑点时保留有效稿并标明待核，技术校验失败的 PSD 不提交。画师自检不能替代人工确认或终审。

制作盘可用空间低于 10 GiB 时暂停制版，最多等待 30 分钟。制作盘和 Photoshop 暂存盘可能不同。暂存盘报满后先释放空间、验证能否重开 PSD，再保留确认稿重试分层。

## 本机准备

使用有 Adobe Photoshop 的已登录 macOS 用户。当前彩绘项目的 Python 环境已经包含 Pillow、NumPy、psd-tools 和 httpx。在新 Mac 上使用 Python 3.9 或以上创建独立虚拟环境并安装这些库。终端首次调用 Photoshop 时，需要在「系统设置 → 隐私与安全性 → 自动化」允许当前运行程序控制 Photoshop。

在「钥匙串访问」的登录钥匙串中核对以下普通密码。账户为当前 Mac 用户名，可用环境变量 `DISPATCH_KEYCHAIN_ACCOUNT` 指定。钥匙串条目 `zaomeng.dispatch.worker` 保存网站配置的同一份 `DISPATCH_WORKER_TOKEN`。另外两个条目 `visual-design.niuyoude.image-api`、`visual-design.runninghub.api` 分别用于临摹和识图。仅在前台运行时也可通过进程环境设置网站令牌。

在此脚本目录使用项目 Python 运行历史样单检测。它回放以往的 AI 结果，真实调用 Photoshop 重开 PSD，通过本机 HTTP 核对三个附件、返修与失败写回。临时目录由命令打印，历史源文件只读。

```sh
PYTHON="$HOME/Documents/ChatGPT/彩绘提取/.local-tools/psd-inspect/bin/python"
"$PYTHON" -Bu smoke.py
```

## 启动和停止

设置站点来源与站点对应的**精确** OSS 下载域名。后者可从该环境的订单素材 HTTPS 地址或 OSS Bucket 配置取得，只写主机名。运行前先在网站配置自动画师及服务令牌。开发调试使用本地预览及隔离数据库。

```sh
export DISPATCH_SITE_URL=http://localhost:5001
export DISPATCH_ASSET_HOSTS='替换为订单素材的实际OSS主机名'
export DISPATCH_CONCURRENCY=2
"$PYTHON" -Bu worker.py --doctor
"$PYTHON" -Bu worker.py
```

`--doctor` 仅检查本机依赖、钥匙串和 Photoshop 连接。前台进程按 Ctrl-C 后停止领取、完成当前任务。需要单次处理时用 `--once`，这会实际领取当前站点的一单。

需要开机登录后常驻时，在计划使用的 Mac 用户会话执行安装。安装会立刻启动并开始领取已排队的任务。

```sh
"$PYTHON" -B service.py install --site "$DISPATCH_SITE_URL" --asset-host "$DISPATCH_ASSET_HOSTS" --concurrency 2
"$PYTHON" -B service.py status
"$PYTHON" -B service.py uninstall
```

安装时多个 OSS 主机分别传 `--asset-host`。日志及工作稿在 `~/Library/Application Support/ZaomengDispatch/`。工作稿保存原照、校正图、提示词、实际生成尺寸与用量、分区图层、PSD、重开效果、内部对照以及视觉审稿回执。卸载保留工作稿。只向指定的站点回传审稿文件。

## 制作与人工处理

程序使用固定模型接口和本地 Photoshop 脚本，按照片和工厂模板识别各区、校正透视、请求 2K 临摹、分离底色与图案，镂空单另做白墨参考通道和三色换底检查。模板提供画布、ppi、色彩模式、位深、ICC 和排版参考。模板中的旧示例图案留在只读参考中。缺模板时按实拍比例做审稿规格。返修引用上一版效果、PSD 合成图、图层清单和反馈标注。

遇到无法判定的刀模、复杂半透墨、缺失参考或 PSD 结构检查失败，会保留本轮文件并向网站回传具体处理原因。网站的重试会建立新一轮，原有素材与草稿保留。已出完整文件但画面有疑点或自动视觉审稿服务暂不可用时，效果、分层 PSD 与对照一起进入私有审稿页，附具体待核项。机器审查结果供管理员审稿，工厂打样和色材透光率需实物确认。

## 用 Codex 彩绘项目制作

为制作服务配置 `DISPATCH_CODEX_PROJECT`（彩绘提取项目的绝对路径）和 `DISPATCH_CODEX_BIN`（已登录的本机 Codex 可执行文件），使用 `DISPATCH_CONCURRENCY` 或安装参数 `--concurrency` 设置同时制作的订单数。使用安装脚本时可传入 `--codex-project`、`--codex-bin` 和可选的 `--codex-no-proxy`。配置仅在服务启动时读取。首次制作从该项目启动本单的 Codex 会话，后续步骤、重试及返修按订单恢复同一会话。每次领取任务时，画师重新读取当前项目流程、本轮材料和审核要求。订单文件、上一版 PSD、效果图和审核员标注保存在该次任务的专属目录。切换前的临时会话从下一次领取时开始建立持久记录。全局经验在彩绘项目维护，单款原稿和反馈按订单传递。

Codex 用 PNG 图层、位置、底色与白墨通道描述制版方案。制作服务负责调用 Photoshop 保存并重开分层 PSD，将重开的图交回 Codex 检查。需要临摹时，Codex 可以提交本单参考图和提示词，服务默认请求 2K；项目也可指定请求尺寸。可读取的原始回图与实际像素交回画师，画师按当前项目流程判断是否采用。审核通过后网站才对买家交付。

桌面和派单画师共用彩绘项目的 `.agents/skills/phone-case-print-extraction/references/订单制作入口.md`。初稿和返修写入原有「视觉设计/outputs/造梦接单_日期/款式」工程；已上传的自动稿收到人工选版交付记录后，在线制作端把选中的 PSD、效果图、透明印刷图及适用的白墨文件更新到「视觉设计/手机壳交付/款式_材质」。同名不同订单分别归档。后台工作目录继续保存会话和同单已取得的生图结果。
