export const workerStages = ['download', 'prepare', 'codex', 'layers', 'model', 'photoshop_wait', 'photoshop', 'verify', 'upload', 'reconnecting', 'capacity_wait'] as const;
export type WorkerStage = typeof workerStages[number];

export const workerStageLabel: Record<WorkerStage, string> = {
  download: '正在下载订单素材',
  prepare: '正在准备制作文件',
  codex: '正在核对原图、制作画稿',
  layers: '正在核对回图、准备分层',
  model: '正在等待画稿生成',
  photoshop_wait: '等待使用 Photoshop',
  photoshop: 'Photoshop 正在组装并重开 PSD',
  verify: '正在核对效果图和图层',
  upload: '正在上传审稿文件',
  reconnecting: '制作端连接中断，正在重连',
  capacity_wait: '制作服务并发已满，正在自动重试',
};
