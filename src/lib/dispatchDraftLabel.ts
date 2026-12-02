export function dispatchDraftLabel(round: number | null, fileVersion: number | null = null) {
  const label = round === null ? "历史稿件" : round === 0 ? "初稿" : `第 ${round} 次修改`;
  return fileVersion && fileVersion > 1 ? `${label} · 文件版 ${fileVersion}` : label;
}
