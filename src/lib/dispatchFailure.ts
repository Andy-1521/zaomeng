// Only return known labels and advice. Worker logs can contain provider or order details.
const result = (label:string, advice:string, retry='处理后按原要求重试') => ({label, advice, retry});

const storageErrors = {
  directory: /^制作端无法(?:创建工作目录|写入跟单状态)，本轮未开始制作/,
  scratch: /暂存盘已满/,
  production: /制作盘仅余/,
  drive: /Windows (系统盘|应用数据盘|用户目录盘|临时盘) [A-Z]: 仅余 [\d.]+ GiB/,
  unchecked: /无法检查 Windows (系统盘|应用数据盘|用户目录盘|临时盘)，请核对可用空间/,
  local: /本机磁盘空间不足/,
};

// The SQL task filters and the job card must agree when a failure retains an older question.
export const workerInterruptionPattern = new RegExp([
  ...Object.values(storageErrors),
  /^(?:画师制作进程未完成|画师启动配置无效|制作端无法启动 Codex|制作端(?:连续三次)?失联)(?:[，：。]|$)/,
].map(pattern => pattern.source).join('|'));

function storageFailure(text: string) {
  if (storageErrors.directory.test(text))
    return result('画师工作目录不可写','请检查制作电脑磁盘空间、目录权限和文件占用，确认可写后重试。','恢复写入后重试');
  if (storageErrors.scratch.test(text)) return result('Photoshop 暂存盘已满','请在制作电脑上释放 Photoshop 暂存盘空间，确认可以重开 PSD 后再继续。');
  if (storageErrors.production.test(text)) return result('制作盘空间不足','请先释放制作盘空间，再检查 Photoshop 暂存盘和文件能否打开。');
  const drive = storageErrors.drive.exec(text)?.[1];
  if (drive) return result(`${drive}空间不足`, `请在制作电脑上释放${drive}空间，确保至少剩余 2 GiB，再重新自检。`, '自检通过后重试');
  const unchecked = storageErrors.unchecked.exec(text)?.[1];
  if (unchecked) return result(`${unchecked}空间无法核实`, `请在制作电脑上检查${unchecked}的访问权限和可用空间，再重新自检。`, '自检通过后重试');
  if (storageErrors.local.test(text)) return result('制作电脑磁盘空间不足','请在制作电脑上检查各磁盘的可用空间，释放空间后重新自检。','自检通过后重试');
  return null;
}

export function isWorkerInterruption(reason?: string | null) {
  return workerInterruptionPattern.test(reason ?? '');
}

export function dispatchFailure(reason?: string | null, stage?: string | null) {
  const text = reason ?? '';
  const storage = storageFailure(text);
  if (storage) return storage;
  if (/制作端(?:连续三次)?失联|画师与网站通信(?:网络连接中断|超时|返回 HTTP (?:429|5\d\d)\b)/.test(text)) return result('制作端连接中断','请检查制作电脑与网站的连接，核对原任务进度和已有稿件，避免重复制作。','连接恢复后重试');
  if (/登录钥匙串|Windows 凭据管理器|Windows 凭据读取|生图凭据格式错误|RunningHub 凭据不可读/.test(text)) return result('制作端凭据不可用','请在制作电脑上检查当前用户能否读取所选通道的凭据。无需修改订单要求。','凭据恢复后重试');
  if (/未提交 action\.json/.test(text)) return result('画师未提交制作步骤','请检查画师的最后回复和已保存的稿件，再从未完成的步骤继续。');
  if (/制作文件名无效/.test(text)) return result('制作文件名无效','请在制作端核对引用的文件名、扩展名与实际文件是否一致。无需买家重新上传。');
  if (/制作步骤异常[（(]FileNotFoundError[）)]/.test(text)) return result('制作文件未找到','请在制作电脑上核对本轮工作目录、输入文件和步骤记录，再决定是否重试。');
  if (/HTTP (401|403)\b/.test(text)) return result('制作端授权待查','请管理员检查制作端登录状态和服务权限，恢复后再继续。');
  if (/Windows 沙箱与文件权限不兼容|Windows 受限命令自检失败/.test(text)) return result('画师工作目录不可用','请管理员检查 Windows 隔离配置，确认画师能读取项目并写入本单目录后再重试。','自检通过后重试');
  if (/画师启动配置无效/.test(text)) return result('画师启动配置无效','请管理员核对画师程序版本和启动参数，修正后再重试。','修正配置后重试');
  if (/制作端无法启动 Codex/.test(text)) return result('画师程序无法启动','请管理员在制作电脑上核对程序路径，确认可以启动后再重试。');
  if (text.includes('画师制作进程未完成')) {
    if (/Windows 报告(?:内存分配失败|系统提交额度不足)/.test(text)) return result('制作电脑内存分配失败','请核对制作电脑的可用内存和虚拟内存，关闭不需要的程序后自检。','自检通过后重试');
    if (text.includes('Windows 报告系统资源不足')) return result('制作电脑资源不足','请检查系统资源和正在运行的任务，释放资源后再自检。','自检通过后重试');
    if (text.includes('Windows 报告进程内存访问异常')) return result('画师程序异常退出','请检查制作电脑的程序崩溃记录和已保存稿件，不能据此判断内存不足。');
    if (text.includes('Windows 报告控制中断')) return result('制作进程被中断','请核对制作电脑的退出记录和已有稿件，确认任务是否还在运行。');
    if (text.includes('Windows 报告本机会话数据库异常或占用')) return result('制作会话暂不可用','请核对制作电脑的会话数据库是否可用、是否有其他进程占用。','会话恢复后重试');
    if (text.includes('制作服务报告用量限制')) return result('制作服务用量受限','请核对制作服务的可用额度和恢复时间，不要重复发起生图。','额度恢复后重试');
    if (text.includes('工具调用记录不完整')) return result('制作会话记录不完整','请先核对已保存的稿件和最近一步操作，再决定从哪一步继续。');
    if (text.includes('制作服务未接受本轮请求')) return result('制作请求未被接受','请检查本轮请求参数和画师版本，修正后再试。','修正后重试');
    return result('画师制作进程未完成','请核对制作日志、已有稿件和生图费用，确认进程已停止后再重试。');
  }
  if (/Codex 项目任务未完成/.test(text)) return result('画师任务未完成','请管理员按订单号核对制作日志，查明中断原因后再重试。');
  if (/制作服务并发已满/.test(text)) return result('制作服务并发已满','请管理员核对制作服务的并发额度和已有稿件。无需买家重新下单。','有空位后继续制作');
  if (/返修对照|返修画布/.test(text)) return result('返修改动待核实','检查是否沿用旧图、漏改标注位置或改了尺寸。请画师换方法修正并提供局部对照。');
  if (/提问稿或核稿记录校验失败|已自检平面稿或对照图校验失败/.test(text)) return result('旧稿续作校验未通过','请先核对已保存的原稿和自检记录，确认可复用后继续制作，不要重新生图。','核对旧稿后继续');
  if (/合成与已确认平面稿不一致/.test(text)) return result('PSD 与确认稿不符','请画师按已确认的效果图修正分层，检查透明度、图层顺序和漏底。','保留确认稿，重试分层');
  if (/核稿请求过大/.test(text)) return result('核稿资料过大','请画师精简本轮核对用的图片，保留原图和已有分层。无需买家重新下单。','精简资料后继续核稿');
  if (/NOT_ENOUGH_BALANCE|额度不足/i.test(text)) return result('生图额度待核对','服务提示额度不足，请管理员核对可用额度和模型权限。无需买家重新下单。','额度恢复后重试');
  if (/不支持画面预审/.test(text)) return result('制作端需更新','请管理员更新画师程序，启用效果图预审后再继续。');
  if (/模型不支持|不支持该输出模式|背景模式无效|思考档位无效/.test(text)) return result('生图模式不支持','请画师调整输出模式或参数。用相同设置重试可能再次失败。');
  if (/拒绝创建|未返回任务号/.test(text)) return result('生图提交未确认','请管理员先核对生图服务的任务记录和拒绝原因，避免重复提交。');
  if (/仍在处理/.test(text)) return result('生图尚未完成','先核对原任务的进度，避免重复生图。','按原要求继续');
  if (/订单素材|订单附件|下载附件|读取图片|图片加载失败/.test(text)) return result('素材读取失败','检查原图和附件能否打开，链接恢复后再试。仅文件损坏时请买家补传。');
  if (/参考图上传/.test(text)) return result('参考图上传失败','请画师核对参考图和生图服务连接，确认上传成功后再开始生图。');
  if (/审稿文件上传|审稿文件超过/.test(text) || stage === 'upload') return result('返稿上传中断','核对网站连接、文件大小和最新稿件记录，避免重复制作。');
  if (/HTTP (429|5\d\d)\b|失联|网络连接中断|重连/.test(text)) return result(stage === 'model' || /生图服务|图像编辑服务/.test(text) ? '生图服务暂不可用' : '制作端连接中断','请先核对服务和网络是否恢复，无需改图或重新下单。','连接恢复后重试');
  if (/超时|超过 \d+ 分钟|分钟上限/.test(text)) return result('制作超时','请先查看画师进度和已有文件，确认任务已停止再试。');
  if (/模板|画布尺寸/.test(text)) return result('模板待核对','检查模板能否打开、画布尺寸及分组是否匹配，再请画师按模板制作。');
  if (/Photoshop|PSD|图层|制版/.test(text) || stage === 'photoshop') return result('PSD 制作中断','请画师检查分层文件能否打开、图层是否完整及制版程序授权。');
  if (/生图|回图|Nano Banana|图像编辑|生成出错/.test(text) || stage === 'model') return result('生图未完成','还不能确定是模型限制还是请求失败。先核对任务结果，再决定调整要求或重试。');
  return result('中断原因待查','现有记录不足以判断原因。请管理员按订单号核对画师日志，再决定是否重试。');
}
