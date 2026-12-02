export const workerStages = ['download', 'prepare', 'codex', 'layers', 'model', 'photoshop_wait', 'photoshop', 'verify', 'upload', 'reconnecting'] as const;
export type WorkerStage = typeof workerStages[number];

export const workerStageLabel: Record<WorkerStage, string> = {
  download: '正在下载订单素材',
  prepare: '正在准备制作文件',
  codex: 'Codex 正在处理订单要求',
  layers: 'Codex 正在处理分层素材',
  model: '正在等待 2K 生图服务返回',
  photoshop_wait: '等待使用 Photoshop',
  photoshop: 'Photoshop 正在组装并重开 PSD',
  verify: 'Codex 正在核对效果图和图层',
  upload: '正在上传审稿文件',
  reconnecting: 'Codex 连接中断，正在重连',
};
