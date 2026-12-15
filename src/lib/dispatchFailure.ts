// Only return known labels and advice. Worker logs can contain provider or order details.
export function isStorageInterruption(reason?: string | null) {
  return /暂存盘已满|制作盘仅余/.test(reason ?? '');
}

export function dispatchFailure(reason?: string | null, stage?: string | null) {
  const text = reason ?? '';
  const result = (label:string, advice:string, retry='处理后按原要求重试') => ({label, advice, retry});
  if (/暂存盘已满/.test(text)) return result('Photoshop 暂存盘已满','请在制作电脑上释放 Photoshop 暂存盘空间，确认可以重开 PSD 后再继续。');
  if (/制作盘仅余/.test(text)) return result('制作盘空间不足','请先释放制作盘空间，再检查 Photoshop 暂存盘和文件能否打开。');
  if (/制作服务并发已满/.test(text)) return result('制作服务并发已满','请管理员核对制作服务的并发额度和已有稿件。无需买家重新下单。','有空位后继续制作');
  if (/返修对照|返修画布/.test(text)) return result('返修改动待核实','检查是否沿用旧图、漏改标注位置或改了尺寸。请画师换方法修正并提供局部对照。');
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
  if (/HTTP (401|403)\b|无法启动|登录及制作/.test(text)) return result('制作端授权待查','请管理员检查制作端登录状态和服务权限，恢复后再继续。');
  if (/HTTP (429|5\d\d)\b|失联|网络连接中断|重连/.test(text)) return result(stage === 'model' || /生图服务|图像编辑服务/.test(text) ? '生图服务暂不可用' : '制作端连接中断','请先核对服务和网络是否恢复，无需改图或重新下单。','连接恢复后重试');
  if (/超时|超过 \d+ 分钟|分钟上限/.test(text)) return result('制作超时','请先查看画师进度和已有文件，确认任务已停止再试。');
  if (/模板|画布尺寸/.test(text)) return result('模板待核对','检查模板能否打开、画布尺寸及分组是否匹配，再请画师按模板制作。');
  if (/Photoshop|PSD|图层|制版/.test(text) || stage === 'photoshop') return result('PSD 制作中断','请画师检查分层文件能否打开、图层是否完整及制版程序授权。');
  if (/生图|回图|Nano Banana|图像编辑|生成出错/.test(text) || stage === 'model') return result('生图未完成','还不能确定是模型限制还是请求失败。先核对任务结果，再决定调整要求或重试。');
  return result('中断原因待查','现有记录不足以判断原因。请管理员按订单号核对画师日志，再决定是否重试。');
}
