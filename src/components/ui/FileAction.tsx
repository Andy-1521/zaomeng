import type { ComponentProps } from "react";
import { ChevronDown, Download, FileCheck2, Images, Layers, ZoomIn } from "lucide-react";
import Button from "./Button";
import styles from "./FileAction.module.css";

const actions = {
  view: "查看大图",
  comparison: "内部对比图",
  hollowComparison: "镂空对比图",
  effectComparison: "效果对比图",
  effect: "下载效果图",
  original: "下载原图",
  results: "下载结果",
  psd: "下载 PSD",
  template: "下载模板",
  layers: "PSD 图层",
  checks: "文件核验详情",
} as const;

type ActionProps = { iconOnly?: boolean; compact?: boolean; shortLabel?: string } & (
  | Pick<ComponentProps<"a">, "download" | "title" | "aria-label"> & { action: Exclude<keyof typeof actions, "layers" | "checks">; href: string }
  | Pick<ComponentProps<"button">, "onClick" | "disabled" | "aria-expanded" | "aria-controls" | "aria-haspopup" | "aria-label" | "title"> & { action: keyof typeof actions; href?: never }
);

export default function FileAction({ action, iconOnly, compact, shortLabel, ...props }: ActionProps) {
  const label = actions[action];
  if (compact) {
    if (action === 'psd') shortLabel = 'PSD';
    else if (action === 'effect') shortLabel = '效果图';
    else iconOnly = true;
  }
  const comparison = action === "comparison" || action === "hollowComparison" || action === "effectComparison";
  const className = iconOnly ? styles.action + " " + styles.iconOnly : styles.action;
  const disclosure = action === 'layers' && props.href === undefined && props['aria-expanded'] !== undefined;
  const Icon = action === 'layers' ? Layers
    : comparison ? Images : action === 'checks' ? FileCheck2 : action === 'view' ? ZoomIn : Download;
  const name = iconOnly || shortLabel ? label : undefined;
  const shared = { className, 'aria-label': name, title: name, 'data-file-action': action };
  const content = <>
    {(!disclosure || iconOnly) && <Icon aria-hidden size={16} strokeWidth={1.8}/>}
    {!iconOnly && <span>{shortLabel ?? label}</span>}
    {disclosure && !iconOnly && <ChevronDown aria-hidden size={15}/>}
  </>;
  if (props.href !== undefined) return <a {...shared} {...props}>{content}</a>;
  return <Button type="button" {...shared} {...props}>{content}</Button>;
}
