import type { ComponentProps } from "react";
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
} as const;

type ActionProps = { iconOnly?: boolean } & (
  | Pick<ComponentProps<"a">, "download" | "title" | "aria-label"> & { action: Exclude<keyof typeof actions, "layers">; href: string }
  | Pick<ComponentProps<"button">, "onClick" | "disabled" | "aria-expanded" | "aria-controls" | "aria-label" | "title"> & { action: keyof typeof actions; href?: never }
);

export default function FileAction({ action, iconOnly, ...props }: ActionProps) {
  const label = actions[action];
  const view = action === "view" || action === "comparison" || action === "hollowComparison" || action === "effectComparison";
  const className = iconOnly ? styles.action + " " + styles.iconOnly : styles.action;
  const content = <>
    {!iconOnly && label}
    {action === "layers"
      ? <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m2 5 6 6 6-6"/></svg>
      : <svg aria-hidden="true" width={iconOnly ? 16 : 13} height={iconOnly ? 16 : 13} viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          {view ? <><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6M7 10h6m-3-3v6"/></> :
            <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>}
        </svg>}
  </>;
  if (props.href !== undefined) return <a className={className} aria-label={iconOnly ? label : undefined} title={iconOnly ? label : undefined} data-file-action={action} {...props}>{content}</a>;
  return <Button type="button" className={className} aria-label={iconOnly ? label : undefined} title={iconOnly ? label : undefined} data-file-action={action} {...props}>{content}</Button>;
}
