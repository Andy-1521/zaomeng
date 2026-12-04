"use client";

import Button from "@/components/ui/Button";
import { calculateRechargePoints, RECHARGE_PRESET_AMOUNTS } from "@/lib/recharge";
import type { CodeCounts, CodeGroup } from "@/storage/database/rechargeCodeManager";
import { diamondPackages, formatDiamonds } from "@/lib/diamondWallet";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Image, { type ImageLoaderProps, type ImageProps } from "next/image";
import { useRouter } from "next/navigation";
import { dispatchReviewsHref } from "@/lib/dispatchView";
import AdminDispatchQueue from "@/components/AdminDispatchQueue";
import AdminSupportDesk, { type SupportTicketRecord, type SupportTicketStatusFilter, type SupportTicketPriorityFilter, type SupportTicketTypeFilter } from "@/components/AdminSupportDesk";
import AdminUsersPanel from "@/components/AdminUsersPanel";
import WorkspaceSelect from "@/components/WorkspaceSelect";
import styles from "./AdminWorkspace.module.css";
import Navbar from "@/components/Navbar";
import { showToast } from "@/lib/toast";
import {
  toUserFacingErrorFromUnknown,
  toUserFacingErrorMessage,
} from "@/lib/userFacingError";

interface GenerationRecord {
  id: string;
  userId: string;
  username: string;
  userAvatar: string;
  toolPage: string; // 彩绘提取
  description: string;
  points: number; // 预估积分
  actualPoints: number; // 实际扣除积分
  remainingPoints: number;
  status: string; // 成功、失败、处理中
  prompt: string;
  requestParams: RequestParamsValue;
  resultData: ResultDataValue;
  psdUrl?: string; // PSD文件下载链接
  createdAt: string;
  orderNumber: string;
  uploadedImage?: string;
}

type TabType = "dispatch" | "generations" | "market-stats" | "users" | "recharge-codes" | "support-tickets";

type RequestParamsValue = Record<string, unknown> | null;

type SmartEditAgentInfo = {
  userInstruction: string;
  summary: string;
  finalPrompt: string;
  agentPrompt: string;
  negativePrompt: string;
  promptSource: string;
  agentName: string;
  agentModel: string;
  editModel: string;
  editTarget: string;
  editBaseUrl: string;
  requestedAspectRatio: string;
  resolvedAspectRatio: string;
  mode: string;
  regionCount: number | null;
};

type ResultDataObject = {
  result_image_url?: string | string[];
  error?: string;
  message?: string;
  debug?: {
    error?: string;
  };
  [key: string]: unknown;
};

type ResultDataValue = string | string[] | ResultDataObject | null;

type RechargeCodeRecord = {
  currency: string;
  id: string;
  code: string;
  amountYuan: number;
  points: number;
  status: "unused" | "redeemed" | "voided";
  createdByName: string | null;
  redeemedByName: string | null;
  redeemedByEmail: string | null;
  createdAt: string;
  redeemedAt: string | null;
};

type RecordFilters = {
  keyword: string;
  toolPage: string;
  status: string;
  diagnostic: string;
  startDate: string;
  endDate: string;
};

type StatsState = {
  total: number;
  colorExtractionCount: number;
  successCount: number;
  failureCount: number;
  processingCount: number;
  failureBreakdown: {
    upstreamErrorCount: number;
    timeoutErrorCount: number;
    missingResultCount: number;
    otherFailureCount: number;
  };
};

type MarketStatsState = {
  paidCents?: number; sellerCents?: number; subsidyCents?: number;
  totalItems: number;
  pendingItems: number;
  approvedItems: number;
  rejectedItems: number;
  delistedItems: number;
  psdItems: number;
  totalPurchases: number;
  totalSalesPoints: number;
  totalSellerPoints: number;
  totalPlatformFeePoints: number;
  todayPurchases: number;
  todaySalesPoints: number;
};

type ToolOption = {
  label: string;
  value: string;
};

type DiagnosticKey =
  | "healthy"
  | "upstream-error"
  | "timeout-error"
  | "missing-result"
  | "other-failure";

type RecordDiagnostic = {
  key: DiagnosticKey;
  label: string;
  summary: string;
  errorMessage: string;
  resultImageCount: number;
  requestImageCount: number;
  badgeClass: string;
  panelClass: string;
  textClass: string;
};

type DiagnosticRecommendation = {
  title: string;
  detail: string;
};

type DiagnosticOption = {
  label: string;
  value: string;
  description: string;
};

type FilterDropdownOption = {
  label: string;
  value: string;
  description?: string;
};


type RechargeCodeStatusFilter = "all" | "unused" | "redeemed" | "voided";
const adminToolOptions: ToolOption[] = [
  { label: "彩绘提取", value: "彩绘提取" },
  { label: "AI生图", value: "AI生图" },
  { label: "智能改图", value: "智能改图" },
  { label: "高清+扩图", value: "高清+扩图" },
  { label: "高清放大", value: "高清放大" },
];

const diagnosticOptions: DiagnosticOption[] = [
  {
    label: "无结果",
    value: "missing-result",
    description: "成功或处理中但没有有效结果图",
  },
  {
    label: "上游失败",
    value: "upstream-error",
    description: "上游服务明确返回失败",
  },
  {
    label: "超时异常",
    value: "timeout-error",
    description: "请求超时或连接中断",
  },
  {
    label: "其他异常",
    value: "other-failure",
    description: "未归类的失败订单",
  },
  { label: "有参考图", value: "has-reference", description: "带输入图的订单" },
  { label: "已有PSD", value: "has-psd", description: "已生成 PSD 的订单" },
];

const adminToolFilterOptions: FilterDropdownOption[] = [
  { label: "全部工具", value: "" },
  ...adminToolOptions,
];

const statusFilterOptions: FilterDropdownOption[] = [
  { label: "全部状态", value: "" },
  { label: "成功", value: "成功" },
  { label: "失败", value: "失败" },
  { label: "处理中", value: "处理中" },
];

const diagnosticFilterOptions: FilterDropdownOption[] = [
  { label: "全部诊断", value: "", description: "显示所有异常和正常订单" },
  ...diagnosticOptions,
];

const timeRangeFilterOptions: FilterDropdownOption[] = [
  { label: "全部时间", value: "" },
  { label: "今天", value: "today" },
  { label: "昨天", value: "yesterday" },
  { label: "最近7天", value: "last7days" },
  { label: "最近30天", value: "last30days" },
  { label: "自定义", value: "custom" },
];

function getNormalizedToolLabel(
  toolPage: string,
  description: string,
  orderNumber: string,
): string {
  if (
    toolPage === "AI生图" ||
    toolPage === "AI生图（图生图）" ||
    description.includes("AI生图") ||
    orderNumber.startsWith("AIG")
  ) {
    return "AI生图";
  }

  if (
    toolPage === "彩绘提取" ||
    toolPage === "彩绘提取2" ||
    description.includes("彩绘提取")
  ) {
    return "彩绘提取";
  }

  if (
    toolPage === "智能改图" ||
    toolPage === "局部改图" ||
    description.includes("智能改图") ||
    description.includes("局部改图") ||
    orderNumber.startsWith("LCL-")
  ) {
    return "智能改图";
  }

  if (
    toolPage === "高清+扩图" ||
    toolPage === "高清+扩图2" ||
    description.includes("高清+扩图") ||
    orderNumber.startsWith("HDO-") ||
    orderNumber.startsWith("HDO2-")
  ) {
    return "高清+扩图";
  }

  if (
    toolPage === "AI扩图" ||
    toolPage === "去除水印" ||
    toolPage === "去水印" ||
    description.includes("去除水印") ||
    description.includes("AI扩图") ||
    orderNumber.startsWith("RW-")
  ) {
    return "高清+扩图";
  }

  if (
    toolPage === "高清放大" ||
    description.includes("高清放大") ||
    orderNumber.startsWith("HD-")
  ) {
    return "高清放大";
  }

  return toolPage || "其他工具";
}

function getToolBadgeClass(toolLabel: string): string {
  if (toolLabel === "彩绘提取")
    return "border-violet-300/25 bg-violet-500/15 text-violet-100";
  if (toolLabel === "AI生图")
    return "border-fuchsia-300/25 bg-fuchsia-500/15 text-fuchsia-100";
  if (toolLabel === "智能改图")
    return "border-sky-300/25 bg-sky-500/15 text-sky-100";
  if (toolLabel === "高清+扩图")
    return "border-cyan-300/25 bg-cyan-500/15 text-cyan-100";
  if (toolLabel === "高清放大")
    return "border-emerald-300/25 bg-emerald-500/15 text-emerald-100";
  return "border-white/15 bg-white/10 text-white/72";
}

function getStringParam(params: RequestParamsValue, key: string): string {
  const value = params?.[key];
  return typeof value === "string" ? value : "";
}

function getNumberParam(
  params: RequestParamsValue,
  key: string,
): number | null {
  const value = params?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function getSmartEditAgentInfo(
  record: GenerationRecord | null,
): SmartEditAgentInfo | null {
  if (!record) return null;

  const toolLabel = getNormalizedToolLabel(
    record.toolPage,
    record.description || "",
    record.orderNumber || "",
  );
  if (toolLabel !== "智能改图") return null;

  const params = record.requestParams;
  return {
    userInstruction: getStringParam(params, "userInstruction"),
    summary:
      getStringParam(params, "summary") ||
      getStringParam(params, "promptSummary"),
    finalPrompt: getStringParam(params, "finalPrompt") || record.prompt || "",
    agentPrompt: getStringParam(params, "agentPrompt"),
    negativePrompt: getStringParam(params, "negativePrompt"),
    promptSource: getStringParam(params, "promptSource"),
    agentName: getStringParam(params, "agentName"),
    agentModel: getStringParam(params, "agentModel"),
    editModel: getStringParam(params, "editModel"),
    editTarget: getStringParam(params, "editTarget"),
    editBaseUrl: getStringParam(params, "editBaseUrl"),
    requestedAspectRatio:
      getStringParam(params, "requestedAspectRatio") ||
      getStringParam(params, "requestedSize"),
    resolvedAspectRatio:
      getStringParam(params, "resolvedAspectRatio") ||
      getStringParam(params, "resolvedSize"),
    mode: getStringParam(params, "mode"),
    regionCount: getNumberParam(params, "regionCount"),
  };
}

function getRequestImageUrls(
  params: RequestParamsValue,
  fallbackUploadedImage?: string,
): string[] {
  const urls: string[] = [];
  const pushIfValid = (value: unknown) => {
    if (typeof value === "string" && value) {
      urls.push(value);
    }
  };

  if (params) {
    const candidates = [
      params.uploadedImage,
      params.uploaded_image,
      params.originalImageUrl,
      params.imageUrl,
    ];
    candidates.forEach(pushIfValid);

    if (Array.isArray(params.urls)) {
      params.urls.forEach(pushIfValid);
    }
  }

  pushIfValid(fallbackUploadedImage);
  return Array.from(new Set(urls));
}

function getResultImageUrls(data: ResultDataValue): string[] {
  if (!data) return [];
  if (typeof data === "string") return [data];
  if (Array.isArray(data))
    return data.filter((item): item is string => typeof item === "string");
  if (typeof data === "object" && data !== null) {
    if (Array.isArray(data.result_image_url)) {
      return data.result_image_url.filter(
        (item): item is string => typeof item === "string",
      );
    }
    if (typeof data.result_image_url === "string") {
      return [data.result_image_url];
    }
  }
  return [];
}

function getRawResultErrorMessage(data: ResultDataValue): string {
  if (!data) return "未知错误";
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return data.join(", ") || "未知错误";

  return data.error || data.message || data.debug?.error || "未知错误";
}

function getResultErrorMessage(data: ResultDataValue): string {
  const rawMessage = getRawResultErrorMessage(data);

  return toUserFacingErrorMessage(rawMessage, "暂时未能完成处理，请稍后重试");
}

function getRecordDiagnostic(
  record: Pick<
    GenerationRecord,
    "status" | "resultData" | "requestParams" | "uploadedImage"
  >,
): RecordDiagnostic {
  const resultImageCount = getResultImageUrls(record.resultData).length;
  const requestImageCount = getRequestImageUrls(
    record.requestParams,
    record.uploadedImage,
  ).length;
  const errorMessage = getRawResultErrorMessage(record.resultData);
  const hasTimeoutError = /ETIMEDOUT|timeout|超时/i.test(errorMessage);
  const hasUpstreamError = /upstream_error|Upstream request failed/i.test(
    errorMessage,
  );

  if (record.status === "失败" && hasUpstreamError) {
    return {
      key: "upstream-error",
      label: "上游失败",
      summary: `上游兼容接口返回失败，当前订单未拿到可用结果。${requestImageCount > 0 ? `该单带 ${requestImageCount} 张参考图，可优先复查上游图像编辑链路。` : "该单没有可识别的参考图信息。"}`,
      errorMessage,
      resultImageCount,
      requestImageCount,
      badgeClass: "border-red-400/20 bg-red-500/10 text-red-100",
      panelClass: "border-red-500/20 bg-red-500/10",
      textClass: "text-red-100",
    };
  }

  if (record.status === "失败" && hasTimeoutError) {
    return {
      key: "timeout-error",
      label: "超时异常",
      summary: `请求在上游或网络链路中超时中断。${requestImageCount > 0 ? `该单带 ${requestImageCount} 张参考图，建议优先检查图片大小、上游处理时长和重试策略。` : "建议优先检查网络稳定性和上游处理时长。"}`,
      errorMessage,
      resultImageCount,
      requestImageCount,
      badgeClass: "border-orange-400/20 bg-orange-500/10 text-orange-100",
      panelClass: "border-orange-500/20 bg-orange-500/10",
      textClass: "text-orange-100",
    };
  }

  if (record.status === "失败") {
    return {
      key: "other-failure",
      label: "其他异常",
      summary: `订单已失败，但不属于上游失败或超时异常。${errorMessage && errorMessage !== "未知错误" ? " 需要结合原始结果数据继续人工排查。" : " 当前错误信息不完整，建议重点查看原始请求与结果数据。"}`,
      errorMessage,
      resultImageCount,
      requestImageCount,
      badgeClass: "border-white/20 bg-white/10 text-white",
      panelClass: "border-white/15 bg-white/[0.05]",
      textClass: "text-white/85",
    };
  }

  if (resultImageCount === 0) {
    return {
      key: "missing-result",
      label: "无结果",
      summary: `${record.status === "处理中" ? "订单仍在处理中，但当前还没有有效结果图。" : "订单状态不是失败，但没有发现有效结果图。"}${requestImageCount > 0 ? ` 该单带 ${requestImageCount} 张参考图，建议对照任务状态和回调入库链路核查。` : " 建议检查任务状态回写和结果入库链路。"}`,
      errorMessage,
      resultImageCount,
      requestImageCount,
      badgeClass: "border-amber-400/20 bg-amber-500/10 text-amber-100",
      panelClass: "border-amber-500/20 bg-amber-500/10",
      textClass: "text-amber-100",
    };
  }

  return {
    key: "healthy",
    label: "结果正常",
    summary: `当前订单已产出 ${resultImageCount} 张结果图${requestImageCount > 0 ? `，并携带 ${requestImageCount} 张参考图` : ""}，未检测到明显异常。`,
    errorMessage,
    resultImageCount,
    requestImageCount,
    badgeClass: "border-emerald-400/20 bg-emerald-500/10 text-emerald-100",
    panelClass: "border-emerald-500/20 bg-emerald-500/10",
    textClass: "text-emerald-100",
  };
}

function getDiagnosticRecommendations(
  record: Pick<
    GenerationRecord,
    "toolPage" | "status" | "requestParams" | "uploadedImage"
  >,
  diagnostic: RecordDiagnostic,
): DiagnosticRecommendation[] {
  const requestImageCount = getRequestImageUrls(
    record.requestParams,
    record.uploadedImage,
  ).length;

  if (diagnostic.key === "upstream-error") {
    return [
      {
        title: "复核上游图像编辑链路",
        detail:
          "优先检查 OpenAI 兼容 images/edits 接口是否在同时间段返回 502、upstream_error 或网关错误。",
      },
      {
        title: "重放同类请求",
        detail: `${requestImageCount > 0 ? `该单带 ${requestImageCount} 张参考图，` : ""}建议用同一张输入图、遮罩和工具参数做一次最小复现，确认是否为稳定可复现的上游故障。`,
      },
      {
        title: "对比同工具近期失败单",
        detail: `查看同一工具 ${record.toolPage || "当前工具"} 在相近时间是否集中失败，快速判断是局部单据问题还是系统性故障。`,
      },
    ];
  }

  if (diagnostic.key === "timeout-error") {
    return [
      {
        title: "检查超时点位",
        detail:
          "先确认是应用侧等待超时、网络中断，还是上游处理时间过长导致的连接超时。",
      },
      {
        title: "核对输入尺寸与复杂度",
        detail: `${requestImageCount > 0 ? `该单带 ${requestImageCount} 张参考图，` : ""}优先检查原图尺寸、参考图数量、遮罩范围和任务复杂度，排除单次请求过重。`,
      },
      {
        title: "复查重试策略",
        detail:
          "确认当前工具是否需要增加重试、缩短单次处理链路，或在超时后补偿回写失败状态。",
      },
    ];
  }

  if (diagnostic.key === "missing-result") {
    return [
      {
        title: "检查结果入库链路",
        detail:
          "重点核对任务执行成功后，结果 URL 是否正确写回 transaction.resultData。",
      },
      {
        title: "检查存储上传结果",
        detail:
          "确认结果图是否已经生成但上传存储失败，或返回结构变化导致前端没有识别出 imageUrl/result_image_url。",
      },
      {
        title: "核对任务真实状态",
        detail: `当前订单状态为 ${record.status}，建议对照任务回调、轮询或异步工作流日志，看是否存在状态已更新但结果未同步的情况。`,
      },
    ];
  }

  if (diagnostic.key === "other-failure") {
    return [
      {
        title: "先看原始请求与结果数据",
        detail:
          "这类订单没有命中已知的上游失败或超时特征，优先查看下方原始请求参数和结果数据。",
      },
      {
        title: "按工具维度对比",
        detail: `对比同一工具 ${record.toolPage || "当前工具"} 的成功单和失败单，排查是否是参数格式、输入图类型或流程分支差异导致。`,
      },
      {
        title: "必要时做单单复现",
        detail:
          "如果错误信息不完整，建议在测试环境或日志中重放该订单，补齐更明确的异常来源。",
      },
    ];
  }

  return [
    {
      title: "结果已正常产出",
      detail:
        "当前订单没有明显异常。如果用户仍反馈问题，优先人工核对结果图质量与业务预期是否一致。",
    },
    {
      title: "必要时检查输入输出一致性",
      detail: `${requestImageCount > 0 ? `该单带 ${requestImageCount} 张参考图，` : ""}可继续核对参考图、描述和最终结果是否匹配。`,
    },
  ];
}

const passthroughImageLoader = ({ src }: ImageLoaderProps) => src;

function SafeImage({ alt, ...props }: Omit<ImageProps, "loader">) {
  return (
    <Image {...props} alt={alt} loader={passthroughImageLoader} unoptimized />
  );
}

function ReportFigures({ items }: { items: { label: string; value: string | number; hint?: string }[] }) {
  return <dl className={styles.figures}>{items.map(item => <div key={item.label}>
    <dt>{item.label}</dt><dd>{item.value}</dd>{item.hint && <small>{item.hint}</small>}
  </div>)}</dl>;
}

async function downloadRecordPsd(record: GenerationRecord) {
  if (!record.psdUrl) return;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 60000);
  try {
    showToast("正在下载 PSD 文件…", "info");
    const response = await fetch(record.psdUrl, { signal: controller.signal });
    if (!response.ok) throw new Error("PSD 下载失败");
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = record.orderNumber + ".psd";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("PSD 文件已下载", "success");
  } catch (error) {
    showToast(controller.signal.aborted ? "下载超时，请重试" : toUserFacingErrorFromUnknown(error, "PSD 下载失败，请重试"), "error");
  } finally {
    window.clearTimeout(timeout);
  }
}

const adminTabs: { key: TabType; label: string; icon: string }[] = [
  { key: "generations", label: "生图记录", icon: "M3 4h18v16H3z M3 16l5-5 4 4 3-3 6 6 M15 8h2" },
  { key: "dispatch", label: "外派订单", icon: "M5 4h14v16H5z M8 8h8 M8 12h8 M8 16h4" },
  { key: "market-stats", label: "图市统计", icon: "M4 4v16h16 M8 16v-5 M13 16V6 M18 16v-8" },
  { key: "users", label: "用户管理", icon: "M14 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M4 19v-1a7 7 0 0 1 14 0v1 M17 6a3 3 0 0 1 0 5 M19 14a5 5 0 0 1 2 4" },
  { key: "recharge-codes", label: "兑换码", icon: "M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4z M15 8v1 M15 12v1 M15 16v1" },
  { key: "support-tickets", label: "用户反馈", icon: "M4 4h16v12H9l-5 4z M8 9h8 M8 12h5" },
];

export default function AdminGenerationsPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<TabType>("generations");
  useEffect(() => {
    function syncTab() {
      const params = new URLSearchParams(window.location.search);
      const key = params.get("tab");
      if (key === "dispatch-reviews") {
        router.replace(dispatchReviewsHref(params.get("job")));
        return;
      }
      setActiveTab(adminTabs.find(tab => tab.key === key)?.key ?? "generations");
    }
    syncTab();
    window.addEventListener("popstate", syncTab);
    return () => window.removeEventListener("popstate", syncTab);
  }, [router]);
  const [records, setRecords] = useState<GenerationRecord[]>([]);
  const [rechargeCodes, setRechargeCodes] = useState<RechargeCodeRecord[]>([]);
  const [supportTickets, setSupportTickets] = useState<SupportTicketRecord[]>([]);
  const [supportTicketStatusFilter, setSupportTicketStatusFilter] =
    useState<SupportTicketStatusFilter>("all");
  const [supportTicketPriorityFilter, setSupportTicketPriorityFilter] =
    useState<SupportTicketPriorityFilter>("all");
  const [supportTicketTypeFilter, setSupportTicketTypeFilter] =
    useState<SupportTicketTypeFilter>("all");
  const [supportTicketKeyword, setSupportTicketKeyword] = useState("");
  const [updatingSupportTicketId, setUpdatingSupportTicketId] = useState<string | null>(null);
  const [supportTicketNoteDrafts, setSupportTicketNoteDrafts] = useState<Record<string, string>>({});
  const [codeWallet, setCodeWallet] = useState<"diamonds" | "points">("diamonds");
  const [rechargeCodeAmount, setRechargeCodeAmount] = useState(6);
  const [codeCount, setCodeCount] = useState(1);
  const [generatedBatch, setGeneratedBatch] = useState<RechargeCodeRecord[]>([]);
  const [generatedRechargeCode, setGeneratedRechargeCode] =
    useState<RechargeCodeRecord | null>(null);
  const [isCreatingRechargeCode, setIsCreatingRechargeCode] = useState(false);
  const [rechargeCodeStatusFilter, setRechargeCodeStatusFilter] =
    useState<RechargeCodeStatusFilter>("all");
  const [rechargeCodeKeyword, setRechargeCodeKeyword] = useState("");
  const [codeSearch, setCodeSearch] = useState("");
  const [codeGroup, setCodeGroup] = useState("");
  const [codePage, setCodePage] = useState(1);
  const [codePageCount, setCodePageCount] = useState(1);
  const [codeMatchingTotal, setCodeMatchingTotal] = useState(0);
  const [rechargeCodeCounts, setRechargeCodeCounts] = useState<CodeCounts>({all:0, unused:0, redeemed:0, voided:0});
  const [codeGroups, setCodeGroups] = useState<CodeGroup[]>([]);
  const codeRequest = useRef(0);
  const [voidingRechargeCodeId, setVoidingRechargeCodeId] = useState<
    string | null
  >(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [previewImages, setPreviewImages] = useState<string[]>([]);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [currentAdminId, setCurrentAdminId] = useState<string | null>(null);
  const [sessionRefreshed, setSessionRefreshed] = useState(false);
  const [showDiagnosticBreakdown, setShowDiagnosticBreakdown] = useState(false);

  // 详情模态框状态
  const [detailModal, setDetailModal] = useState<{
    open: boolean;
    record: GenerationRecord | null;
  }>({
    open: false,
    record: null,
  });
  const [showGenerationFilters, setShowGenerationFilters] = useState(false);

  // 搜索和筛选参数
  const [searchKeyword, setSearchKeyword] = useState("");
  const [filterToolPage, setFilterToolPage] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterDiagnostic, setFilterDiagnostic] = useState("");
  const [filterTimeRange, setFilterTimeRange] = useState("");
  const [filterStartDate, setFilterStartDate] = useState("");
  const [filterEndDate, setFilterEndDate] = useState("");

  // 统计数据
  const [totalStats, setTotalStats] = useState<StatsState>({
    total: 0,
    colorExtractionCount: 0,
    successCount: 0,
    failureCount: 0,
    processingCount: 0,
    failureBreakdown: {
      upstreamErrorCount: 0,
      timeoutErrorCount: 0,
      missingResultCount: 0,
      otherFailureCount: 0,
    },
  });
  const [marketStats, setMarketStats] = useState<MarketStatsState | null>(null);
  const [marketError, setMarketError] = useState(false);
  const [marketAttempt, setMarketAttempt] = useState(0);
  const [marketPreview, setMarketPreview] = useState(false);
  useEffect(() => {
    if (activeTab !== "market-stats" || !sessionRefreshed || !currentAdminId) return;
    const controller = new AbortController();
    setMarketError(false);
    setMarketStats(null);
    async function load() {
      try {
        const response = await fetch("/api/market/stats?view=overview", { signal: controller.signal, cache: "no-store" });
        const payload = await response.json();
        if (!response.ok || !payload.success) throw new Error();
        if (!controller.signal.aborted) {
          setMarketPreview(payload.preview === true);
          setMarketStats(payload.data);
        }
      } catch {
        if (!controller.signal.aborted) setMarketError(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [activeTab, currentAdminId, sessionRefreshed, marketAttempt]);


  // 计算派生统计
  const successRate =
    totalStats.total > 0
      ? Math.round((totalStats.successCount / totalStats.total) * 100)
      : 0;
  const totalPointsConsumed = records.reduce(
    (sum, r) => sum + (r.actualPoints > 0 ? r.actualPoints : 0),
    0,
  );
  const processingCount =
    totalStats.processingCount ||
    records.filter(
      (record) => record.status === "处理中" || record.status === "pending",
    ).length;

  const derivedToolStats = records.reduce<Record<string, number>>(
    (acc, record) => {
      const toolLabel = getNormalizedToolLabel(
        record.toolPage,
        record.description || "",
        record.orderNumber || "",
      );
      acc[toolLabel] = (acc[toolLabel] || 0) + 1;
      return acc;
    },
    {},
  );

  const activeToolSummary = adminToolOptions
    .map((option) => ({
      ...option,
      count: derivedToolStats[option.label] || 0,
    }))
    .filter((option) => option.count > 0 || option.value === filterToolPage);
  const activeGenerationFilterCount = [
    searchKeyword,
    filterToolPage,
    filterStatus,
    filterDiagnostic,
    filterTimeRange,
  ].filter(Boolean).length;

  const [supportTicketCounts,setSupportTicketCounts] = useState({all:0,pending:0,processing:0,resolved:0,closed:0,urgent:0});
  const [supportPage,setSupportPage] = useState(1);
  const [supportPages,setSupportPages] = useState(1);
  const [supportMatched,setSupportMatched] = useState(0);
  const [supportSearch,setSupportSearch] = useState("");
  const [supportRevision,setSupportRevision] = useState(0);
  const supportRequest = useRef(0);
  useEffect(() => {
    const timer = setTimeout(() => { setSupportSearch(supportTicketKeyword.trim()); setSupportPage(1); },300);
    return () => clearTimeout(timer);
  }, [supportTicketKeyword]);

  const searchDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const recordRequest = useRef(0);
  const appliedRecordFilters = useRef<RecordFilters>({keyword:"", toolPage:"", status:"", diagnostic:"", startDate:"", endDate:""});

  const loadRecords = useCallback(
    async (pageNum = 0, filters: RecordFilters = appliedRecordFilters.current) => {
      const request = ++recordRequest.current;
      appliedRecordFilters.current = filters;
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({skip: String(pageNum * 50), limit: "50"});
        const {keyword, toolPage, status, diagnostic, startDate, endDate} = filters;
        if (keyword) params.append("keyword", keyword);
        if (toolPage) params.append("toolPage", toolPage);
        if (status) params.append("status", status);
        if (diagnostic) params.append("diagnostic", diagnostic);
        if (startDate) params.append("startDate", new Date(startDate + "T00:00:00").toISOString());
        if (endDate) params.append("endDate", new Date(endDate + "T23:59:59.999").toISOString());

        const response = await fetch(
          `/api/admin/generations?${params.toString()}`,
          {
            credentials: "include",
          },
        );
        const data = await response.json();

        if (request !== recordRequest.current) return;
        if (response.ok && data.success) {
          setPage(pageNum);
          if (pageNum === 0) {
            setRecords(data.data.records);
            const newStats = {
              total: data.data.total || 0,
              colorExtractionCount: data.data.stats?.colorExtractionCount || 0,
              successCount: data.data.stats?.successCount || 0,
              failureCount: data.data.stats?.failureCount || 0,
              processingCount: data.data.stats?.processingCount || 0,
              failureBreakdown: {
                upstreamErrorCount:
                  data.data.stats?.failureBreakdown?.upstreamErrorCount || 0,
                timeoutErrorCount:
                  data.data.stats?.failureBreakdown?.timeoutErrorCount || 0,
                missingResultCount:
                  data.data.stats?.failureBreakdown?.missingResultCount || 0,
                otherFailureCount:
                  data.data.stats?.failureBreakdown?.otherFailureCount || 0,
              },
            };
            setTotalStats(newStats);
          } else {
            // 按 id 去重，避免筛选条件下分页数据重叠导致 key 重复
            setRecords((prev) => {
              const existingIds = new Set(prev.map((r) => r.id));
              const newRecords = data.data.records.filter(
                (r: { id: string }) => !existingIds.has(r.id),
              );
              return [...prev, ...newRecords];
            });
          }
          setHasMore(data.data.records.length >= 50);
        } else {
          setError(
            toUserFacingErrorMessage(
              data.message,
              "获取生图记录失败，请稍后重试",
            ),
          );
        }
      } catch {
        if (request === recordRequest.current) setError("获取生图记录失败，请稍后重试");
      } finally {
        if (request === recordRequest.current) setLoading(false);
      }
    }, [],
  );

  const getCurrentFilters = useCallback(
    (overrides?: Partial<RecordFilters>): RecordFilters => {
      return {
        keyword: overrides?.keyword ?? searchKeyword,
        toolPage: overrides?.toolPage ?? filterToolPage,
        status: overrides?.status ?? filterStatus,
        diagnostic: overrides?.diagnostic ?? filterDiagnostic,
        startDate: overrides?.startDate ?? filterStartDate,
        endDate: overrides?.endDate ?? filterEndDate,
      };
    },
    [
      filterDiagnostic,
      filterEndDate,
      filterStartDate,
      filterStatus,
      filterToolPage,
      searchKeyword,
    ],
  );

  const triggerRecordSearch = useCallback(
    (overrides?: Partial<RecordFilters>) => {
      if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
      const filters = getCurrentFilters(overrides);
      setPage(0);
      void loadRecords(0, filters);
    },
    [getCurrentFilters, loadRecords],
  );

  const loadRechargeCodes = useCallback(async () => {
    const request = ++codeRequest.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ page:String(codePage), status:rechargeCodeStatusFilter, group:codeGroup });
      const response = await fetch("/api/admin/recharge-codes?" + params, {
        credentials: "include", cache: "no-store",
        headers: { "X-Recharge-Search": encodeURIComponent(codeSearch) },
      });
      const result = await response.json();
      if (request !== codeRequest.current) return;
      if (!response.ok || !result.success) throw new Error("加载兑换码失败");
      setRechargeCodes(result.data);
      setRechargeCodeCounts(result.counts);
      setCodeGroups(result.groups);
      setCodeMatchingTotal(result.total);
      setCodePageCount(Math.max(1, Math.ceil(result.total / result.pageSize)));
      setCodePage(result.page);
    } catch {
      if (request === codeRequest.current) setError("加载兑换码失败，请稍后重试");
    } finally {
      if (request === codeRequest.current) setLoading(false);
    }
  }, [codePage, rechargeCodeStatusFilter, codeGroup, codeSearch]);

  const loadSupportTickets = useCallback(async () => {
    const request = ++supportRequest.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({page:String(supportPage),status:supportTicketStatusFilter,priority:supportTicketPriorityFilter,type:supportTicketTypeFilter,keyword:supportSearch});
      const response = await fetch("/api/admin/support-tickets?" + params, { credentials:"include", cache:"no-store" });
      const result = await response.json();
      if (supportRequest.current !== request) return;
      if (!response.ok || !result.success) throw new Error("加载用户反馈失败");
      setSupportTickets(result.data);
      setSupportTicketCounts(result.counts);
      setSupportMatched(result.total);
      setSupportPages(Math.max(1,Math.ceil(result.total / result.pageSize)));
      setSupportPage(result.page);
    } catch {
      if (supportRequest.current === request) setError("加载用户反馈失败，请稍后重试");
    } finally {
      if (supportRequest.current === request) setLoading(false);
    }
  }, [supportPage,supportSearch,supportTicketPriorityFilter,supportTicketStatusFilter,supportTicketTypeFilter]);

  const updateSupportTicket = useCallback(
    async (ticket: SupportTicketRecord, patch: Partial<Pick<SupportTicketRecord, "status" | "priority" | "adminNote">>) => {
      setUpdatingSupportTicketId(ticket.id);
      try {
        const response = await fetch("/api/admin/support-tickets", {
          method: "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: ticket.id, ...patch }),
        });
        const data = (await response.json()) as {
          success?: boolean;
          data?: SupportTicketRecord;
          message?: string;
        };

        if (!response.ok || !data.success || !data.data) {
          showToast(toUserFacingErrorMessage(data.message, "更新反馈失败，请稍后重试"), "error");
          return;
        }

        const updated = data.data;
        setSupportTickets(current => current.map(item => item.id === updated.id ? updated : item));
        setSupportRevision(value => value + 1);
        if (patch.adminNote !== undefined) {
          setSupportTicketNoteDrafts(current => {
            if (current[updated.id] !== patch.adminNote) return current;
            const next = { ...current };
            delete next[updated.id];
            return next;
          });
        }
        window.dispatchEvent(new Event("supportTicketsChanged"));
        showToast("反馈已更新", "success");
      } catch (error) {
        showToast(toUserFacingErrorFromUnknown(error, "更新反馈失败，请稍后重试"), "error");
      } finally {
        setUpdatingSupportTicketId(null);
      }
    },
    [],
  );

  const createRechargeCode = async () => {
    if (
      !Number.isInteger(rechargeCodeAmount) ||
      rechargeCodeAmount < 1 ||
      rechargeCodeAmount > 5000
    ) {
      showToast("请输入 1 - 5000 元的整数额度", "error");
      return;
    }

    setIsCreatingRechargeCode(true);
    try {
      const response = await fetch("/api/admin/recharge-codes", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet: codeWallet, amountYuan: rechargeCodeAmount, count: codeCount }),
      });
      const data = (await response.json()) as {
        success?: boolean;
        data?: RechargeCodeRecord;
        records?: RechargeCodeRecord[];
        message?: string;
      };

      if (!response.ok || !data.success || !data.data) {
        showToast(
          toUserFacingErrorMessage(data.message, "生成兑换码失败，请稍后重试"),
          "error",
        );
        return;
      }

      const batch = data.records || [data.data];
      setGeneratedRechargeCode(data.data);
      setGeneratedBatch(batch);
      await loadRechargeCodes();
      showToast("兑换码已生成", "success");
    } catch {
      showToast("生成兑换码失败，请稍后重试", "error");
    } finally {
      setIsCreatingRechargeCode(false);
    }
  };

  const copyText = useCallback(
    async (text: string, successMessage = "已复制") => {
      if (!text) {
        showToast("没有可复制的内容", "error");
        return;
      }

      try {
        await navigator.clipboard.writeText(text);
        showToast(successMessage, "success");
      } catch {
        showToast("复制失败，请手动复制", "error");
      }
    },
    [],
  );

  const getCustomerSummary = useCallback((record: GenerationRecord) => {
    const resultImages = getResultImageUrls(record.resultData);
    const requestImages = getRequestImageUrls(
      record.requestParams,
      record.uploadedImage,
    );
    const diagnostic = getRecordDiagnostic(record);
    const points = record.actualPoints > 0 ? record.actualPoints : 0;
    return [
      `用户: ${record.username} / ${record.userId}`,
      `订单: ${record.orderNumber}`,
      `工具: ${getNormalizedToolLabel(record.toolPage, record.description || "", record.orderNumber || "")}`,
      `状态: ${record.status} / ${diagnostic.label}`,
      `积分: ${points}`,
      `图片: 结果 ${resultImages.length} 张，参考 ${requestImages.length} 张`,
      diagnostic.errorMessage && diagnostic.errorMessage !== "未知错误"
        ? `原因: ${diagnostic.errorMessage}`
        : `摘要: ${diagnostic.summary}`,
    ].join("\n");
  }, []);

  const copyVisibleIssueSummaries = useCallback(async () => {
    const issueRecords = records
      .filter((record) => {
        const diagnostic = getRecordDiagnostic(record);
        return (
          record.status === "失败" ||
          record.status === "处理中" ||
          diagnostic.key !== "healthy"
        );
      })
      .slice(0, 20);

    if (issueRecords.length === 0) {
      showToast("本页没有可复制的异常订单", "info");
      return;
    }

    await copyText(
      issueRecords
        .map((record) => getCustomerSummary(record))
        .join("\n\n---\n\n"),
      `已复制 ${issueRecords.length} 条异常摘要`,
    );
  }, [copyText, getCustomerSummary, records]);

  const downloadRecordResults = useCallback(
    async (record: GenerationRecord) => {
      const resultImages = getResultImageUrls(record.resultData);
      if (resultImages.length === 0) {
        showToast("该订单没有可下载的结果图", "error");
        return;
      }

      try {
        showToast(
          resultImages.length > 1
            ? `正在准备 ${resultImages.length} 张结果图...`
            : "正在准备结果图...",
          "info",
        );
        for (let index = 0; index < resultImages.length; index += 1) {
          const imageUrl = resultImages[index];
          const fileName = `${record.orderNumber}-${index + 1}.png`;
          const response = await fetch(
            `/api/image/download-url?url=${encodeURIComponent(imageUrl)}&filename=${encodeURIComponent(fileName)}`,
            {
              credentials: "include",
            },
          );
          const data = (await response.json()) as {
            success?: boolean;
            data?: { downloadUrl?: string };
            message?: string;
          };
          if (!response.ok || !data.success || !data.data?.downloadUrl) {
            throw new Error(data.message || "生成下载链接失败");
          }
          window.open(data.data.downloadUrl, "_blank", "noopener,noreferrer");
        }
      } catch (error) {
        showToast(
          toUserFacingErrorFromUnknown(error, "结果图下载失败，请重试"),
          "error",
        );
      }
    },
    [],
  );

  const voidRechargeCode = useCallback(
    async (item: RechargeCodeRecord) => {
      if (item.status !== "unused") {
        showToast("只有未兑换的兑换码可以作废", "error");
        return;
      }

      if (!confirm(`确定作废兑换码 ${item.code} 吗？作废后用户不能再兑换。`)) {
        return;
      }

      setVoidingRechargeCodeId(item.id);
      try {
        const response = await fetch("/api/admin/recharge-codes", {
          method: "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: item.id, action: "void" }),
        });
        const data = (await response.json()) as {
          success?: boolean;
          data?: RechargeCodeRecord;
          message?: string;
        };
        if (!response.ok || !data.success || !data.data) {
          showToast(
            toUserFacingErrorMessage(
              data.message,
              "作废兑换码失败，请稍后重试",
            ),
            "error",
          );
          return;
        }

        await loadRechargeCodes();
        setGeneratedBatch(current => current.filter(record => record.id !== item.id));
        if (generatedRechargeCode?.id === item.id) {
          setGeneratedRechargeCode(data.data);
        }
        showToast("兑换码已作废", "success");
      } catch (error) {
        showToast(
          toUserFacingErrorFromUnknown(error, "作废兑换码失败，请稍后重试"),
          "error",
        );
      } finally {
        setVoidingRechargeCodeId(null);
      }
    },
    [generatedRechargeCode, loadRechargeCodes],
  );

  const handleToolPageChange = (value: string) => {

    setFilterToolPage(value);
    triggerRecordSearch({ toolPage: value });
  };

  const handleStatusChange = (value: string) => {

    setFilterStatus(value);
    triggerRecordSearch({ status: value });
  };

  const handleDiagnosticChange = (value: string) => {

    setFilterDiagnostic(value);
    triggerRecordSearch({ diagnostic: value });
  };

  const handleDiagnosticShortcut = (diagnosticKey: DiagnosticKey) => {

    if (diagnosticKey === "healthy") {
      setFilterDiagnostic("");
      triggerRecordSearch({ diagnostic: "" });
      return;
    }

    const nextStatus = diagnosticKey === "missing-result" ? "" : "失败";
    setFilterStatus(nextStatus);
    setFilterDiagnostic(diagnosticKey);
    triggerRecordSearch({ status: nextStatus, diagnostic: diagnosticKey });
  };

  const handleTimeRangeChange = (value: string) => {

    const now = new Date();
    const formatDate = (date: Date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    let startDate = "";
    let endDate = "";

    switch (value) {
      case "today":
        startDate = formatDate(now);
        endDate = startDate;
        break;
      case "yesterday": {
        const yesterday = new Date(now);
        yesterday.setDate(yesterday.getDate() - 1);
        startDate = formatDate(yesterday);
        endDate = startDate;
        break;
      }
      case "last7days": {
        const last7Days = new Date(now);
        last7Days.setDate(last7Days.getDate() - 6);
        startDate = formatDate(last7Days);
        endDate = formatDate(now);
        break;
      }
      case "last30days": {
        const last30Days = new Date(now);
        last30Days.setDate(last30Days.getDate() - 29);
        startDate = formatDate(last30Days);
        endDate = formatDate(now);
        break;
      }
      case "custom":
        startDate = filterStartDate;
        endDate = filterEndDate;
        break;
      default:
        break;
    }

    setFilterTimeRange(value);
    setFilterStartDate(startDate);
    setFilterEndDate(endDate);

    if (value !== "custom") {
      triggerRecordSearch({ startDate, endDate });
    }
  };

  const refreshSession = useCallback(async () => {
    if (new URLSearchParams(window.location.search).get("tab") === "dispatch-reviews") return;
    try {
      const userStr = localStorage.getItem("user");
      if (!userStr) {
        showToast("登录状态已失效，请重新登录", "error");
        router.push("/login?next=/admin/generations");
        return;
      }

      const user = JSON.parse(userStr);

      const response = await fetch("/api/auth/refresh", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.id }),
      });

      const data = await response.json();

      if (data.success) {
        localStorage.setItem("user", JSON.stringify(data.data));
        if (!data.data.isAdmin) {
          showToast("当前账号暂无管理员权限", "error");
          router.replace("/home");
          return;
        }
        setCurrentAdminId(data.data.id);
        setSessionRefreshed(true);
      } else if (response.status === 401) {
        router.replace("/login?next=" + encodeURIComponent(window.location.pathname + window.location.search));
      } else {
        setError("管理员身份校验失败，请刷新重试");
      }
    } catch {
      setError("管理员身份暂时无法校验，请刷新重试");
    }
  }, [router]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void refreshSession();
    }, 0);

    return () => window.clearTimeout(timeoutId);
  }, [refreshSession]);

  useEffect(() => {
    return () => {
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
      }
    };
  }, []);



  useEffect(() => {
    if (!sessionRefreshed || !currentAdminId) return;
    if (activeTab === "generations") {
      void loadRecords();
      return () => {
        recordRequest.current++;
        if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
      };
    }
    if (activeTab === "recharge-codes") {
      void loadRechargeCodes();
      return () => { codeRequest.current++; };
    }
  }, [activeTab, sessionRefreshed, currentAdminId, loadRecords, loadRechargeCodes]);

  useEffect(() => {
    if (activeTab !== "support-tickets" || !sessionRefreshed || !currentAdminId) return;
    void loadSupportTickets();
    return () => { supportRequest.current++; };
  }, [activeTab, sessionRefreshed, currentAdminId, loadSupportTickets, supportRevision]);

  const handleLoadMore = () => {
    const nextPage = page + 1;
    void loadRecords(nextPage);
  };

  const handleResetFilters = () => {

    setSearchKeyword("");
    setFilterToolPage("");
    setFilterStatus("");
    setFilterDiagnostic("");
    setFilterTimeRange("");
    setFilterStartDate("");
    setFilterEndDate("");
    setPage(0);
    triggerRecordSearch({
      keyword: "",
      toolPage: "",
      status: "",
      diagnostic: "",
      startDate: "",
      endDate: "",
    });
  };

  // 快速筛选：点击统计卡片自动筛选
  const handleQuickFilter = (
    toolPage?: string,
    nextStatus?: string,
    nextDiagnostic?: string,
  ) => {

    const newToolPage =
      toolPage !== undefined
        ? toolPage === filterToolPage
          ? ""
          : toolPage
        : filterToolPage;
    const newStatus =
      nextStatus !== undefined
        ? nextStatus === filterStatus
          ? ""
          : nextStatus
        : filterStatus;
    const newDiagnostic =
      nextDiagnostic !== undefined
        ? nextDiagnostic === filterDiagnostic
          ? ""
          : nextDiagnostic
        : filterDiagnostic;
    setFilterToolPage(newToolPage);
    setFilterStatus(newStatus);
    setFilterDiagnostic(newDiagnostic);
    setPage(0);
    triggerRecordSearch({
      keyword: searchKeyword,
      toolPage: newToolPage,
      status: newStatus,
      diagnostic: newDiagnostic,
      startDate: filterStartDate,
      endDate: filterEndDate,
    });
  };

  // 防抖搜索：输入时自动搜索
  const handleSearchInput = (value: string) => {
    setSearchKeyword(value);
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current);
    }
    searchDebounceRef.current = setTimeout(() => {
      triggerRecordSearch({
        keyword: value,
        toolPage: filterToolPage,
        status: filterStatus,
        diagnostic: filterDiagnostic,
        startDate: filterStartDate,
        endDate: filterEndDate,
      });
    }, 300);
  };

  const resetSupportTicketFilters = () => {
    setSupportTicketStatusFilter("all");
    setSupportTicketPriorityFilter("all");
    setSupportTicketTypeFilter("all");
    setSupportTicketKeyword("");
    setSupportSearch("");
    setSupportPage(1);
  };

  // 获取状态标签
  const getStatusBadge = (status: string) => {
    const statusConfig: Record<
      string,
      { dotClass: string; labelClass: string }
    > = {
      成功: { dotClass: "bg-green-500", labelClass: "text-emerald-300" },
      失败: { dotClass: "bg-red-500", labelClass: "text-rose-300" },
      处理中: { dotClass: "bg-amber-500", labelClass: "text-amber-300" },
    };
    const config = statusConfig[status];
    if (!config) return <span className="text-white/60">{status}</span>;

    return (
      <div className="inline-flex items-center gap-1.5">
        <span
          className={`w-2 h-2 rounded-full ${config.dotClass} ${status === "处理中" ? "animate-pulse" : ""}`}
        />
        <span className={`text-sm font-medium ${config.labelClass}`}>
          {status}
        </span>
      </div>
    );
  };

  const renderToolBadge = (record: GenerationRecord) => {
    const toolLabel = getNormalizedToolLabel(
      record.toolPage,
      record.description || "",
      record.orderNumber || "",
    );
    return (
      <span
        className={`inline-flex rounded-full border px-2.5 py-1 text-xs font-medium ${getToolBadgeClass(toolLabel)}`}
      >
        {toolLabel}
      </span>
    );
  };

  // 格式化时间（更简洁）
  const formatTime = (dateStr: string) => {
    const date = new Date(dateStr);
    const now = new Date();
    const isToday = date.toDateString() === now.toDateString();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const isYesterday = date.toDateString() === yesterday.toDateString();

    const time = date.toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });
    if (isToday) return `今天 ${time}`;
    if (isYesterday) return `昨天 ${time}`;
    return (
      date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" }) +
      " " +
      time
    );
  };

  const detailRecord = detailModal.record;
  const detailResultImages = detailRecord
    ? getResultImageUrls(detailRecord.resultData)
    : [];
  const detailRequestImages = detailRecord
    ? getRequestImageUrls(
        detailRecord.requestParams,
        detailRecord.uploadedImage,
      )
    : [];
  const detailDiagnostic = detailRecord
    ? getRecordDiagnostic(detailRecord)
    : null;
  const detailSmartEditAgent = getSmartEditAgentInfo(detailRecord);
  const detailRecommendations =
    detailRecord && detailDiagnostic
      ? getDiagnosticRecommendations(detailRecord, detailDiagnostic)
      : [];
  const detailCustomerSummary = detailRecord
    ? getCustomerSummary(detailRecord)
    : "";

  if (!sessionRefreshed) return <main role="status" className="grid min-h-dvh place-content-center gap-3 bg-[#0b1019] text-sm text-white/70">
    {error || "正在验证管理员身份…"}
    {error && <Button variant="secondary" className="rounded-lg py-2" onClick={() => { setError(null); void refreshSession(); }}>重试</Button>}
  </main>;

  return (
    <>
      <div className={styles.workspace}>
        <Navbar showUserMenu={false} />
        <div className={styles.frame}>
          <aside className={styles.rail}>
            <div className={styles.railInner}>
              <div className={styles.railTitle}>
                <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="m12 2 8 3v6c0 5-4 8.5-8 11-4-2.5-8-6-8-11V5z"/><path d="m8.5 11.5 2.5 2.5 4.5-5"/></svg>
                管理员后台
              </div>
              <nav className={styles.nav} aria-label="后台栏目">
                {adminTabs.map(tab => <Button key={tab.key} type="button" aria-current={activeTab === tab.key ? "page" : undefined}
                  onClick={() => {
                    if (tab.key === activeTab) return;
                    setError(null);
                    const url = new URL(window.location.href);
                    url.searchParams.set("tab", tab.key);
                    url.searchParams.delete("job");
                    window.history.pushState(null, "", url);
                    setActiveTab(tab.key);
                    setPage(0);
                    window.scrollTo(0, 0);
                  }}>
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={tab.icon} /></svg>
                  {tab.label}
                </Button>)}
              </nav>
            </div>
          </aside>
          <main className={styles.main}>
            <h1 className={styles.title}>{adminTabs.find(tab => tab.key === activeTab)?.label}</h1>
            <div className={styles.content}>
            {error && (
              <div className="bg-red-500/10 border border-red-500/20 rounded-lg px-4 py-3 mb-6">
                <p role="alert" className="text-rose-200 text-sm">{error}</p>
              </div>
            )}

            {/* ===== Market Stats Tab ===== */}
            {activeTab === "dispatch" && sessionRefreshed && <AdminDispatchQueue />}
            {activeTab === "market-stats" && !marketStats && <div role="status" className="p-6 text-sm text-white/65">{marketError ? <>图市统计暂时无法读取。<Button onClick={() => setMarketAttempt(n => n + 1)} className="ml-2 text-cyan-200">重试</Button></> : "正在加载图市统计…"}</div>}
            {activeTab === "market-stats" && marketStats && (
              <div className="flex-1 min-h-0 flex flex-col gap-3">
                <section className={styles.surface}>
                  <header className={styles.panelHead}><h2>交易概况</h2><span>{marketPreview ? "本地预览仅提供素材数量" : "今日按北京时间统计"}</span></header>
                  <ReportFigures items={[
                    {label:"今日成交", value:marketStats.todayPurchases ?? "—", hint:"单"},
                    {label:"累计成交", value:marketStats.totalPurchases ?? "—", hint:"单"},
                    {label:"素材总数", value:marketStats.totalItems, hint:"个"},
                    {label:"含 PSD 素材", value:marketStats.psdItems, hint:"个"},
                  ]}/>
                </section>
                <section className={styles.surface} aria-label="素材状态">
                  <header className={styles.panelHead}><h2>素材状态</h2>
                    <Button variant="primary" type="button" className={styles.action} onClick={() => router.push(marketStats.pendingItems > 0 ? "/market?tab=pending" : "/market")}>
                      {marketStats.pendingItems > 0 ? "处理待审核" : "查看图市"}
                    </Button>
                  </header>
                  <ReportFigures items={[{label:"待审核",value:marketStats.pendingItems},{label:"已上架",value:marketStats.approvedItems},
                    {label:"已驳回",value:marketStats.rejectedItems},{label:"已下架",value:marketStats.delistedItems}]}/>
                </section>
                {!marketPreview && <>
                  <section className={styles.surface} aria-label="钻石结算">
                    <header className={styles.panelHead}><h2>钻石结算</h2><span>累计 · 钻石</span></header>
                    <ReportFigures items={[
                      {label:"买家实付", value:marketStats.paidCents == null ? "—" : formatDiamonds(marketStats.paidCents)},
                      {label:"卖家收益", value:marketStats.sellerCents == null ? "—" : formatDiamonds(marketStats.sellerCents)},
                      {label:"平台补贴", value:marketStats.subsidyCents == null ? "—" : formatDiamonds(marketStats.subsidyCents)},
                      {label:"平台净收益", value:marketStats.paidCents == null || marketStats.sellerCents == null ? "—" : formatDiamonds(marketStats.paidCents - marketStats.sellerCents),hint:"买家实付 − 卖家收益"},
                    ]}/>
                  </section>
                  <details className={styles.surface}><summary className={styles.disclosure}>历史积分交易</summary>
                    <ReportFigures items={[{label:"累计成交积分",value:marketStats.totalSalesPoints},{label:"卖家收益",value:marketStats.totalSellerPoints},
                      {label:"平台收益",value:marketStats.totalPlatformFeePoints},{label:"今日成交积分",value:marketStats.todaySalesPoints}]}/>
                  </details>
                </>}
              </div>
            )}

            {activeTab === "users" && sessionRefreshed && currentAdminId && <AdminUsersPanel adminId={currentAdminId} />}

            {/* ===== Recharge Codes Tab ===== */}
            {activeTab === "recharge-codes" && (
              <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-4">
                <section className={styles.surface+" p-4"}>
                  <div className="flex flex-col gap-4">
                    <div>
                      <h2 className="text-lg font-semibold text-white">
                        生成充值兑换码
                      </h2>
                      <p className="mt-1 text-sm text-white/42">
                        完整卡密仅在生成时显示，请及时复制整批并导入链动小铺对应面额。
                      </p>
                    </div>

                    <div className="flex flex-wrap items-end gap-3">
                      <div className="grid gap-1 text-xs text-white/65">账户
                        <WorkspaceSelect label="充值账户" value={codeWallet} disabled={isCreatingRechargeCode}
                          options={[{value:"diamonds",label:"钻石"},{value:"points",label:"积分"}]} onChange={value => {
                            const wallet = value === "points" ? "points" : "diamonds";
                            setCodeWallet(wallet);
                            setRechargeCodeAmount(wallet === "points" ? RECHARGE_PRESET_AMOUNTS[0] : diamondPackages[0].amount);
                            setGeneratedRechargeCode(null);
                            setGeneratedBatch([]);
                          }} />
                      </div>
                      <div className="grid gap-1 text-xs text-white/65">兑换额度（元）
                        <WorkspaceSelect label="兑换额度（元）" value={String(rechargeCodeAmount)}
                          onChange={value => setRechargeCodeAmount(Number(value))}
                          options={codeWallet === "points" ? RECHARGE_PRESET_AMOUNTS.map(yuan => ({value:String(yuan),label:`¥${yuan} · ${calculateRechargePoints(yuan).toLocaleString()} 积分`}))
                          : diamondPackages.map(item => ({value:String(item.amount),label:`${item.amount} 钻 · ${item.vip ? "VIP" : "普通"}`}))} />
                      </div>
                      <label className="grid gap-1 text-xs text-white/65">数量
                        <input type="number" min="1" max="200" value={codeCount} onChange={e => setCodeCount(Number(e.target.value))} className="h-9 w-20 rounded-lg border bg-black/25 px-2 text-sm" />
                      </label>
                      <Button variant="primary"
                        type="button"
                        onClick={() => void createRechargeCode()}
                        disabled={isCreatingRechargeCode || !Number.isInteger(codeCount) || codeCount < 1 || codeCount > 200}
                        className={styles.action}
                      >
                        {isCreatingRechargeCode ? "生成中..." : "生成兑换码"}
                      </Button>
                    </div>
                  </div>

                  {generatedRechargeCode && (
                    <div className="mt-4 rounded-2xl border border-emerald-400/24 bg-emerald-500/10 p-4">
                      <p className="text-sm text-emerald-100/70">最新生成</p>
                      <div className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <div>
                          <p className="break-all font-mono text-lg sm:text-2xl font-semibold tracking-[0.12em] text-emerald-100">
                            {generatedRechargeCode.code}
                          </p>
                          <p className="mt-1 text-sm text-emerald-100/62">
                            ¥{generatedRechargeCode.amountYuan} /{" "}
                            {generatedRechargeCode.currency === "points" ? generatedRechargeCode.points.toLocaleString() + " 积分" : generatedRechargeCode.amountYuan + " 钻"} ·{" "}
                            {generatedRechargeCode.status === "voided"
                              ? "已作废"
                              : generatedRechargeCode.status === "redeemed"
                                ? "已兑换"
                                : "未兑换"}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            onClick={() =>
                              void copyText(
                                generatedBatch.map(record => record.code).join("\n"),
                                "本批兑换码已复制",
                              )
                            }
                            className="rounded-xl border border-emerald-300/20 bg-emerald-300/10 px-4 py-2 text-sm text-emerald-100 transition hover:bg-emerald-300/16"
                          >
                            复制本批 {generatedBatch.length} 张
                          </Button>
                          {generatedRechargeCode.status === "unused" && (
                            <Button
                              type="button"
                              onClick={() =>
                                void voidRechargeCode(generatedRechargeCode)
                              }
                              disabled={
                                voidingRechargeCodeId ===
                                generatedRechargeCode.id
                              }
                              className="rounded-xl border border-red-300/20 bg-red-500/10 px-4 py-2 text-sm text-red-100 transition hover:bg-red-500/16 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {voidingRechargeCodeId ===
                              generatedRechargeCode.id
                                ? "作废中..."
                                : "作废"}
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </section>

                <section className={styles.surface+" p-4"}>
                  <h2 className="text-base font-semibold text-white">站内兑换码统计</h2>
                  <p className="mt-1 text-xs text-white/55">按站内生成与核销记录统计。链动小铺可售库存待核对。</p>
                  <div className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                    {([["已生成",rechargeCodeCounts.all], ["未兑换",rechargeCodeCounts.unused], ["已兑换",rechargeCodeCounts.redeemed], ["已作废",rechargeCodeCounts.voided]] as const).map(([label,count]) =>
                      <div key={label} className="border-l border-white/15 pl-3"><span className="text-white/62">{label}</span><strong className="block text-lg text-white">{count.toLocaleString()}</strong></div>)}
                  </div>
                  {codeGroups.length > 0 && <details className="mt-3 text-sm"><summary className="cursor-pointer text-white/75">按账户和面额查看</summary>
                    <div className="mt-2 overflow-x-auto"><table className="w-full text-left text-xs">
                      <thead className="text-white/55"><tr>{["账户","面额","生成","未兑","已兑","作废"].map(label=><th key={label} className="px-2 py-2">{label}</th>)}</tr></thead>
                      <tbody>{codeGroups.map(g=><tr key={g.currency+g.amount} className="border-t border-white/10 text-white/80">
                        <td className="px-2 py-2">{g.currency === "points" ? "积分" : g.currency === "vip" ? "VIP 钻石" : "普通钻石"}</td><td>¥{g.amount}</td><td>{g.all}</td><td>{g.unused}</td><td>{g.redeemed}</td><td>{g.voided}</td>
                      </tr>)}</tbody></table></div>
                  </details>}
                </section>
                <section aria-label="兑换码记录" className={styles.surface+" min-w-0"}>
                  <div className="space-y-3 border-b border-white/10 px-4 py-3">
                    <div className="flex items-center justify-between gap-2"><h2 className="text-base font-semibold text-white">兑换码记录</h2><Button type="button" className="text-sm text-white/70" onClick={() => void loadRechargeCodes()}>刷新</Button></div>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <WorkspaceSelect label="账户和面额" value={codeGroup} onChange={value => {setCodePage(1);setCodeGroup(value);}}
                        options={[{value:"",label:"全部账户和面额"}, ...codeGroups.map(g => ({value:g.currency+":"+g.amount,label:`${g.currency === "points" ? "积分" : g.currency === "vip" ? "VIP 钻石" : "普通钻石"} · ¥${g.amount}`}))]} />
                      <WorkspaceSelect label="兑换码状态" value={rechargeCodeStatusFilter} onChange={value => {setCodePage(1);setRechargeCodeStatusFilter(value as RechargeCodeStatusFilter);}}
                        options={[{value:"all",label:"全部状态"},{value:"unused",label:"未兑换"},{value:"redeemed",label:"已兑换"},{value:"voided",label:"已作废"}]} />
                      <form className="flex min-w-[min(100%,240px)] flex-1 items-center gap-2" onSubmit={event=>{event.preventDefault();setCodePage(1);setCodeSearch(rechargeCodeKeyword.trim());}}>
                        <input aria-label="搜索兑换码记录" type="search" value={rechargeCodeKeyword} maxLength={128} onChange={event=>{setRechargeCodeKeyword(event.target.value);if(!event.target.value){setCodePage(1);setCodeSearch("");}}} placeholder="卡密末四位、额度或完整账号" className="min-w-32 flex-1 rounded-lg border border-white/15 bg-black/40 px-2.5 py-2 text-white placeholder-white/45" />
                        <Button className="shrink-0 rounded-lg border border-white/15 px-3 py-2">搜索</Button>
                      </form>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-white/65"><span>共 {codeMatchingTotal} 条 · 第 {codePage} / {codePageCount} 页</span>
                      <div className="flex gap-2"><Button type="button" disabled={loading || codePage<=1} className="rounded-md border border-white/15 px-2 py-1 disabled:opacity-35" onClick={()=>setCodePage(n=>n-1)}>上一页</Button>
                      <Button type="button" disabled={loading || codePage>=codePageCount} className="rounded-md border border-white/15 px-2 py-1 disabled:opacity-35" onClick={()=>setCodePage(n=>n+1)}>下一页</Button></div>
                    </div>
                  </div>

                  {rechargeCodes.length === 0 ? (
                    <div className="flex h-full items-center justify-center py-20 text-sm text-white/50">
                      {loading ? "正在加载兑换码…" : error ? "兑换码记录暂时无法读取" : codeSearch || codeGroup || rechargeCodeStatusFilter !== "all" ? "暂无符合条件的兑换码" : "暂无兑换码"}
                    </div>
                  ) : (
                    <div>
                      {rechargeCodes.map(item => <article key={item.id} className={styles.codeRow}>
                        <div><strong className="font-mono">{item.code}</strong>
                          <p className={styles.secondary}>¥{item.amountYuan} · {item.currency === "points" ? item.points.toLocaleString() + " 积分" : item.amountYuan + (item.currency === "vip" ? " VIP 钻石" : " 普通钻石")}</p>
                        </div>
                        <div><span className={item.status === "redeemed" ? "text-emerald-200" : item.status === "voided" ? "text-white/55" : "text-sky-200"}>
                          {item.status === "redeemed" ? "已兑换" : item.status === "voided" ? "已作废" : "未兑换"}</span>
                          <p className={styles.secondary}>生成于 {formatTime(item.createdAt)}</p>
                        </div>
                        <div className={styles.codeDetails}>
                          <details><summary className="cursor-pointer text-violet-200">核销详情</summary>
                            <dl className={styles.factList}>
                              <div><dt>生成人</dt><dd>{item.createdByName || "暂无记录"}</dd></div>
                              {item.status === "redeemed" && <>
                                <div><dt>兑换用户</dt><dd>{[item.redeemedByName,item.redeemedByEmail].filter(Boolean).join(" · ") || "暂无记录"}</dd></div>
                                <div><dt>兑换时间</dt><dd>{item.redeemedAt ? formatTime(item.redeemedAt) : "暂无记录"}</dd></div>
                              </>}
                            </dl>
                          </details>
                          {item.status === "unused" && <Button type="button" disabled={voidingRechargeCodeId === item.id}
                            onClick={() => void voidRechargeCode(item)} className="rounded-lg border border-rose-300/20 px-2.5 py-1.5 text-xs text-rose-200">
                            {voidingRechargeCodeId === item.id ? "作废中…" : "作废"}
                          </Button>}
                        </div>
                      </article>)}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* ===== Support Tickets Tab ===== */}
            {activeTab === "support-tickets" && (
              <AdminSupportDesk
                tickets={supportTickets}
                counts={supportTicketCounts}
                matched={supportMatched}
                page={supportPage}
                pages={supportPages}
                loading={loading}
                filters={{ status: supportTicketStatusFilter, priority: supportTicketPriorityFilter, type: supportTicketTypeFilter }}
                keyword={supportTicketKeyword}
                onKeyword={setSupportTicketKeyword}
                onStatus={(value) => { setSupportPage(1); setSupportTicketStatusFilter(value); }}
                onPriority={(value) => { setSupportPage(1); setSupportTicketPriorityFilter(value); }}
                onType={(value) => { setSupportPage(1); setSupportTicketTypeFilter(value); }}
                onReset={resetSupportTicketFilters}
                onRefresh={loadSupportTickets}
                onPage={setSupportPage}
                drafts={supportTicketNoteDrafts}
                onDraft={(id, value) => setSupportTicketNoteDrafts(current => ({ ...current, [id]: value }))}
                updatingId={updatingSupportTicketId}
                onUpdate={updateSupportTicket}
                copyText={copyText}
                formatTime={formatTime}
              />
            )}

            {/* ===== Generations Tab ===== */}
            {activeTab === "generations" && (
              <div className="flex-1 min-h-0 flex flex-col gap-3">
                <div className={styles.metrics}>
                  <Button
                    onClick={handleResetFilters}
                    className="rounded-xl border border-white/10 bg-white/[0.05] p-3 text-left transition-colors hover:bg-white/[0.08]"
                  >
                    <div className="text-xs text-white/45">{activeGenerationFilterCount ? "匹配订单" : "总订单"}</div>
                    <div className="mt-1 text-2xl font-semibold tabular-nums text-white">
                      {totalStats.total}
                    </div>
                  </Button>

                  <Button
                    onClick={() => handleQuickFilter(undefined, "处理中")}
                    aria-pressed={filterStatus === "处理中"}
                    className={`rounded-xl border p-3 text-left transition-colors ${filterStatus === "处理中" ? "border-sky-400/40 bg-sky-500/10" : "border-white/10 bg-white/[0.05] hover:bg-white/[0.08]"}`}
                  >
                    <div className="text-xs text-white/45">处理中</div>
                    <div className="mt-1 text-2xl font-semibold tabular-nums text-sky-300">
                      {processingCount}
                    </div>
                  </Button>

                  <Button
                    onClick={() => handleQuickFilter(undefined, "失败")}
                    aria-pressed={filterStatus === "失败"}
                    className={`rounded-xl border p-3 text-left transition-colors ${filterStatus === "失败" ? "border-red-400/40 bg-red-500/10" : "border-white/10 bg-white/[0.05] hover:bg-white/[0.08]"}`}
                  >
                    <div className="text-xs text-white/45">失败</div>
                    <div className="mt-1 text-2xl font-semibold tabular-nums text-red-300">
                      {totalStats.failureCount}
                    </div>
                  </Button>

                  <Button
                    onClick={() => handleQuickFilter(undefined, "成功")}
                    aria-pressed={filterStatus === "成功"}
                    className={`rounded-xl border p-3 text-left transition-colors ${filterStatus === "成功" ? "border-emerald-400/40 bg-emerald-500/10" : "border-white/10 bg-white/[0.05] hover:bg-white/[0.08]"}`}
                  >
                    <div className="text-xs text-white/45">成功率</div>
                    <div className="mt-1 text-2xl font-semibold tabular-nums text-emerald-300">
                      {successRate}
                      <span className="ml-1 text-sm text-emerald-200/70">
                        %
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-white/35">
                      成功 {totalStats.successCount} 单
                    </div>
                  </Button>

                  <Button
                    onClick={() => handleQuickFilter("彩绘提取")}
                    aria-pressed={filterToolPage === "彩绘提取"}
                    className={`rounded-xl border p-3 text-left transition-colors ${filterToolPage === "彩绘提取" ? "border-violet-400/40 bg-violet-500/10" : "border-white/10 bg-white/[0.05] hover:bg-white/[0.08]"}`}
                  >
                    <div className="text-xs text-white/45">彩绘提取</div>
                    <div className="mt-1 text-2xl font-semibold tabular-nums text-violet-200">
                      {totalStats.colorExtractionCount}
                    </div>
                  </Button>

                  <div className="rounded-xl border border-white/10 bg-white/[0.05] p-3 text-left">
                    <div className="text-xs text-white/45">已加载订单消耗积分</div>
                    <div className="mt-1 text-2xl font-semibold tabular-nums text-amber-300">
                      {totalPointsConsumed}
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-white/10 bg-white/[0.04] p-2.5 flex-shrink-0">
                  <div className="mb-2 flex items-center justify-between gap-2 sm:hidden">
                    <div>
                      <div className="text-sm font-medium text-white/78">
                        筛选
                      </div>
                      <div className="mt-0.5 text-xs text-white/38">
                        {activeGenerationFilterCount > 0
                          ? `已启用 ${activeGenerationFilterCount} 项筛选`
                          : "默认显示全部生图记录"}
                      </div>
                    </div>
                    <Button
                      type="button"
                      onClick={() =>
                        setShowGenerationFilters((current) => !current)
                      }
                      className="rounded-full border border-white/12 bg-white/[0.055] px-3 py-1.5 text-xs text-white/68 transition hover:bg-white/[0.1] hover:text-white"
                    >
                      {showGenerationFilters ? "收起" : "展开"}
                    </Button>
                  </div>

                  <div
                    className={`${showGenerationFilters ? "flex" : "hidden"} flex-col gap-2 sm:flex sm:flex-row sm:flex-wrap sm:items-center`}
                  >
                    <div className="w-full sm:max-w-sm sm:min-w-[220px] sm:flex-1">
                      <input
                        type="search"
                        aria-label="搜索生图记录"
                        value={searchKeyword}
                        onChange={(e) => handleSearchInput(e.target.value)}
                        placeholder="搜索用户名、订单号或异常信息..."
                        className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm text-white placeholder-white/35 focus:outline-none focus:border-purple-500 transition-colors"
                      />
                    </div>

                    <WorkspaceSelect label="工具" value={filterToolPage} options={adminToolFilterOptions} onChange={handleToolPageChange} />
                    <WorkspaceSelect label="订单状态" value={filterStatus} options={statusFilterOptions} onChange={handleStatusChange} />
                    <WorkspaceSelect label="诊断" value={filterDiagnostic} options={diagnosticFilterOptions} onChange={handleDiagnosticChange} />
                    <WorkspaceSelect label="时间范围" value={filterTimeRange} options={timeRangeFilterOptions} onChange={handleTimeRangeChange} />
                    {filterTimeRange === "custom" && (
                      <>
                        <input
                          type="date" aria-label="开始日期"
                          value={filterStartDate}
                          onChange={(e) => setFilterStartDate(e.target.value)}
                          className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500 transition-colors sm:w-auto"
                        />
                        <input
                          type="date" aria-label="结束日期"
                          value={filterEndDate}
                          onChange={(e) => setFilterEndDate(e.target.value)}
                          className="w-full rounded-xl border border-white/15 bg-black/40 px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500 transition-colors sm:w-auto"
                        />
                        <Button variant="primary"
                          onClick={() => {

                            triggerRecordSearch();
                          }}
                          className="w-full rounded-xl px-4 py-2 text-sm font-medium hover:opacity-90 transition-opacity sm:w-auto"
                        >
                          应用时间
                        </Button>
                      </>
                    )}

                    <Button
                      onClick={handleResetFilters}
                      className="w-full rounded-xl border border-white/12 px-3 py-2 text-sm text-white/65 hover:text-white hover:bg-white/10 transition-colors sm:w-auto"
                    >
                      重置
                    </Button>
                  </div>

                  {activeToolSummary.length > 0 && (
                    <div
                      className={`${showGenerationFilters ? "flex" : "hidden"} mt-2 flex-wrap gap-2 sm:flex`}
                    >
                      {activeToolSummary.map((option) => {
                        const active = filterToolPage === option.value;
                        return (
                          <Button
                            key={option.value}
                            onClick={() => handleQuickFilter(option.value)}
                            className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs transition-colors ${active ? getToolBadgeClass(option.label) : "border-white/12 bg-white/[0.03] text-white/65 hover:bg-white/[0.08]"}`}
                          >
                            <span>{option.label}</span>
                            <span title="已加载记录中的数量" className="tabular-nums text-white/55">
                              {option.count}
                            </span>
                          </Button>
                        );
                      })}
                    </div>
                  )}

                  {(totalStats.failureCount > 0 || totalStats.failureBreakdown.missingResultCount > 0) && (
                    <div className="mt-2 border-t border-white/10 pt-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Button type="button" aria-expanded={showDiagnosticBreakdown} className={styles.rowAction}
                          onClick={() => setShowDiagnosticBreakdown(value => !value)}>异常分布 {showDiagnosticBreakdown ? "▴" : "▾"}</Button>
                        <Button type="button" onClick={() => void copyVisibleIssueSummaries()} className={styles.rowAction}>复制异常摘要</Button>
                      </div>
                      {showDiagnosticBreakdown && <div className="mt-2 flex flex-wrap gap-2">
                        {([{key:"upstream-error",label:"上游失败",count:totalStats.failureBreakdown.upstreamErrorCount},
                          {key:"timeout-error",label:"超时异常",count:totalStats.failureBreakdown.timeoutErrorCount},
                          {key:"missing-result",label:"无结果",count:totalStats.failureBreakdown.missingResultCount},
                          {key:"other-failure",label:"其他异常",count:totalStats.failureBreakdown.otherFailureCount}] as const).map(item =>
                          <Button type="button" key={item.key} aria-pressed={filterDiagnostic === item.key} className={styles.rowAction}
                            onClick={() => handleDiagnosticShortcut(item.key)}>{item.label} {item.count}</Button>)}
                      </div>}
                    </div>
                  )}
                </div>

                <section className={styles.surface} aria-label="生成订单列表" aria-busy={loading}>
                  <header className={styles.panelHead}><h2>生成订单</h2>
                    <span>{loading ? "正在读取…" : `已显示 ${records.length} 条 · 匹配 ${totalStats.total} 单`}</span>
                  </header>
                  {records.length === 0 ? <p role="status" className="p-6 text-sm text-white/60">{loading ? "正在加载生图记录…" : error ? "生图记录暂时无法读取" : "暂无生图记录"}</p> :
                    records.map(record => {
                      const requests = getRequestImageUrls(record.requestParams, record.uploadedImage);
                      const results = getResultImageUrls(record.resultData);
                      const diagnostic = getRecordDiagnostic(record);
                      return <article key={record.id} className={styles.recordRow}>
                        <div className={styles.recordIdentity}>
                          <div className="flex flex-wrap items-center gap-2">{renderToolBadge(record)}{getStatusBadge(record.status)}</div>
                          <h3 className="mt-2 break-all font-mono text-sm font-medium">{record.orderNumber || record.id}</h3>
                          <p className={styles.secondary}>{record.username} · {formatTime(record.createdAt)}</p>
                          {diagnostic.key !== "healthy" && record.status !== "处理中" && <p className="mt-1 break-words text-xs text-amber-200">{diagnostic.label}</p>}
                        </div>
                        <div className={styles.previews}>
                          {[{label:"参考",urls:requests},{label:"结果",urls:results}].map(({label,urls}) =>
                            <Button key={label} type="button" className={styles.imagePreview} aria-label={`${label}图 ${urls.length} 张`} disabled={!urls.length}
                              onClick={() => {setPreviewImages(urls);setPreviewIndex(0);}}>
                              {urls.length > 0 && <SafeImage src={urls[0]} alt="" fill sizes="55px" className="object-cover"/>}
                              <span>{label} {urls.length}</span>
                            </Button>)}
                        </div>
                        <div className={styles.recordActions}><span className="flex items-center gap-1 text-xs text-amber-200">
                          <SafeImage src="/points-icon.png" alt="" width={13} height={13}/>{Math.max(0,record.actualPoints)} 积分</span>
                          <Button type="button" className={styles.rowAction} onClick={() => setDetailModal({open:true,record})}>详情</Button>
                          {record.psdUrl && <Button type="button" className={styles.rowAction} onClick={() => void downloadRecordPsd(record)}>下载 PSD</Button>}
                        </div>
                      </article>;
                    })}
                  {hasMore && records.length > 0 && <div className="border-t border-white/10 p-3 text-center">
                    <Button type="button" className={styles.rowAction} disabled={loading} onClick={handleLoadMore}>{loading ? "加载中…" : "加载更多"}</Button>
                  </div>}
                </section>
              </div>
            )}

            {/* Image preview modal */}
            {previewImages.length > 0 && (
              <div
                className="fixed inset-0 z-50 flex flex-col items-center justify-center p-8"
                style={{ backgroundColor: "rgba(0, 0, 0, 0.9)" }}
                onClick={() => {
                  setPreviewImages([]);
                  setPreviewIndex(0);
                }}
              >
                <div className="text-white/80 mb-4 text-sm">
                  图片 {previewIndex + 1} / {previewImages.length}
                </div>
                <div className="relative w-full max-w-5xl h-full max-h-[80vh] flex items-center justify-center">
                  {previewImages.length > 1 && previewIndex > 0 && (
                    <Button
                      className="absolute left-4 z-10 bg-black/50 hover:bg-black/70 text-white rounded-full p-2 transition-colors"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPreviewIndex((prev) => Math.max(0, prev - 1));
                      }}
                    >
                      <svg
                        className="w-6 h-6"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M15 19l-7-7 7-7"
                        />
                      </svg>
                    </Button>
                  )}

                  <SafeImage
                    src={previewImages[previewIndex]}
                    alt={`预览 ${previewIndex + 1}`}
                    fill
                    sizes="100vw"
                    className="object-contain"
                  />

                  {previewImages.length > 1 &&
                    previewIndex < previewImages.length - 1 && (
                      <Button
                        className="absolute right-4 z-10 bg-black/50 hover:bg-black/70 text-white rounded-full p-2 transition-colors"
                        onClick={(e) => {
                          e.stopPropagation();
                          setPreviewIndex((prev) =>
                            Math.min(previewImages.length - 1, prev + 1),
                          );
                        }}
                      >
                        <svg
                          className="w-6 h-6"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M9 5l7 7-7 7"
                          />
                        </svg>
                      </Button>
                    )}
                </div>

                {previewImages.length > 1 && (
                  <div className="flex gap-2 mt-4 overflow-x-auto max-w-full">
                    {previewImages.map((img, idx) => (
                      <Button
                        key={idx}
                        className={`flex-shrink-0 w-16 h-16 rounded-lg overflow-hidden border-2 transition-colors ${
                          idx === previewIndex
                            ? "border-white"
                            : "border-transparent hover:border-white/30"
                        }`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setPreviewIndex(idx);
                        }}
                      >
                        <div className="relative h-full w-full">
                          <SafeImage
                            src={img}
                            alt={`缩略图 ${idx + 1}`}
                            fill
                            sizes="64px"
                            className="object-cover"
                          />
                        </div>
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Detail modal */}
            {detailModal.open && detailRecord && (
              <div
                className="fixed inset-0 z-50 flex items-center justify-center p-8"
                style={{ backgroundColor: "rgba(0, 0, 0, 0.6)" }}
                onClick={() => setDetailModal({ open: false, record: null })}
              >
                <div
                  className="bg-black border border-white/20 rounded-2xl p-6 max-w-4xl w-full max-h-[84vh] overflow-y-auto shadow-xl"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex justify-between items-start mb-5">
                    <div>
                      <h2 className="text-lg font-bold">订单详情</h2>
                      <p className="mt-1 text-xs text-white/42">
                        客服摘要、图片、诊断和原始数据
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        onClick={() =>
                          void copyText(detailCustomerSummary, "客服摘要已复制")
                        }
                        className="rounded-xl border border-white/12 bg-white/[0.055] px-3 py-2 text-xs text-white/70 transition hover:bg-white/[0.12] hover:text-white"
                      >
                        复制摘要
                      </Button>
                      <Button
                        onClick={() =>
                          setDetailModal({ open: false, record: null })
                        }
                        className="text-white/60 hover:text-white transition-colors"
                      >
                        <svg
                          className="w-5 h-5"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M6 18L18 6M6 6l12 12"
                          />
                        </svg>
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-5">
                    <div className="rounded-xl border border-cyan-300/16 bg-cyan-500/[0.075] p-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <div className="text-xs text-cyan-100/62">
                            客服摘要
                          </div>
                          <div className="mt-2 text-sm leading-6 text-cyan-50/86">
                            {detailDiagnostic?.label || detailRecord.status} ·{" "}
                            {detailResultImages.length} 张结果图 ·{" "}
                            {detailRequestImages.length} 张参考图 ·{" "}
                            {detailRecord.actualPoints > 0
                              ? detailRecord.actualPoints
                              : 0}{" "}
                            积分
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            onClick={() =>
                              void copyText(
                                detailRecord.orderNumber,
                                "订单号已复制",
                              )
                            }
                            className="rounded-lg border border-white/12 bg-black/20 px-2.5 py-1.5 text-xs text-white/72 hover:bg-white/10 hover:text-white"
                          >
                            复制订单
                          </Button>
                          <Button
                            type="button"
                            onClick={() =>
                              void copyText(
                                detailRecord.userId,
                                "用户 UID 已复制",
                              )
                            }
                            className="rounded-lg border border-white/12 bg-black/20 px-2.5 py-1.5 text-xs text-white/72 hover:bg-white/10 hover:text-white"
                          >
                            复制UID
                          </Button>
                          {detailRecord.psdUrl && <Button type="button" className={styles.rowAction} onClick={() => void downloadRecordPsd(detailRecord)}>下载 PSD</Button>}
                          <Button
                            type="button"
                            onClick={() =>
                              void downloadRecordResults(detailRecord)
                            }
                            disabled={detailResultImages.length === 0}
                            className="rounded-lg border border-emerald-300/18 bg-emerald-500/[0.12] px-2.5 py-1.5 text-xs text-emerald-100 hover:bg-emerald-500/[0.18] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            下载结果
                          </Button>
                        </div>
                      </div>
                      <pre className="mt-3 whitespace-pre-wrap rounded-lg border border-white/10 bg-black/20 p-3 text-xs leading-5 text-cyan-50/72">
                        {detailCustomerSummary}
                      </pre>
                    </div>

                    <div className="grid gap-3 md:grid-cols-4">
                      <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                        <div className="text-xs text-white/45">订单号</div>
                        <div className="mt-2 text-sm font-mono break-all">
                          {detailRecord.orderNumber}
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                        <div className="text-xs text-white/45">工具</div>
                        <div className="mt-2">
                          {renderToolBadge(detailRecord)}
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                        <div className="text-xs text-white/45">状态</div>
                        <div className="mt-2">
                          {getStatusBadge(detailRecord.status)}
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                        <div className="text-xs text-white/45">积分</div>
                        <div className="mt-2 text-sm">
                          <span className="font-medium tabular-nums">
                            {detailRecord.actualPoints > 0
                              ? detailRecord.actualPoints
                              : 0}
                          </span>
                          {detailRecord.points !== detailRecord.actualPoints &&
                            detailRecord.status === "成功" && (
                              <span className="ml-2 text-white/50">
                                预估 {detailRecord.points}
                              </span>
                            )}
                        </div>
                      </div>
                    </div>

                    <div className="grid gap-5 lg:grid-cols-[1.1fr_1fr]">
                      <div className="space-y-4">
                        {detailDiagnostic && (
                          <div
                            className={`rounded-xl border p-4 ${detailDiagnostic.panelClass}`}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div>
                                <div className="text-xs text-white/55">
                                  故障摘要
                                </div>
                                <div
                                  className={`mt-2 inline-flex rounded-full border px-2.5 py-1 text-xs font-medium ${detailDiagnostic.badgeClass}`}
                                >
                                  {detailDiagnostic.label}
                                </div>
                              </div>
                              <Button
                                onClick={() =>
                                  handleDiagnosticShortcut(detailDiagnostic.key)
                                }
                                className="rounded-lg border border-white/12 px-2.5 py-1.5 text-xs text-white/70 hover:bg-white/10 hover:text-white transition-colors"
                              >
                                查看同类订单
                              </Button>
                            </div>
                            <div
                              className={`mt-3 text-sm leading-6 ${detailDiagnostic.textClass}`}
                            >
                              {detailDiagnostic.summary}
                            </div>
                            <div className="mt-3 flex flex-wrap gap-2 text-xs text-white/55">
                              <span className="rounded-full border border-white/10 bg-black/20 px-2 py-1">
                                结果图 {detailDiagnostic.resultImageCount} 张
                              </span>
                              <span className="rounded-full border border-white/10 bg-black/20 px-2 py-1">
                                参考图 {detailDiagnostic.requestImageCount} 张
                              </span>
                              <span className="rounded-full border border-white/10 bg-black/20 px-2 py-1">
                                状态 {detailRecord.status}
                              </span>
                            </div>
                            {detailDiagnostic.key !== "healthy" &&
                              detailDiagnostic.errorMessage &&
                              detailDiagnostic.errorMessage !== "未知错误" && (
                                <div className="mt-3 rounded-lg border border-white/10 bg-black/25 p-3 text-xs text-white/75 break-words">
                                  {detailDiagnostic.errorMessage}
                                </div>
                              )}
                          </div>
                        )}

                        {detailRecommendations.length > 0 && (
                          <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                            <div className="text-xs text-white/45">
                              故障处理建议
                            </div>
                            <div className="mt-3 space-y-3">
                              {detailRecommendations.map((item, index) => (
                                <div
                                  key={`${item.title}-${index}`}
                                  className="rounded-lg border border-white/10 bg-black/20 p-3"
                                >
                                  <div className="text-sm font-medium text-white/90">
                                    {index + 1}. {item.title}
                                  </div>
                                  <div className="mt-1 text-sm leading-6 text-white/65">
                                    {item.detail}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                          <div className="text-xs text-white/45">用户</div>
                          <div className="mt-3 flex items-center gap-3">
                            <div className="relative h-9 w-9 overflow-hidden rounded-full">
                              <SafeImage
                                src={
                                  detailRecord.userAvatar ||
                                  "/images/avatar.png"
                                }
                                alt={detailRecord.username}
                                fill
                                sizes="36px"
                                className="object-cover"
                              />
                            </div>
                            <div>
                              <div className="text-sm font-medium">
                                {detailRecord.username}
                              </div>
                              <div className="text-xs text-white/45">
                                {detailRecord.userId}
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                          <div className="text-xs text-white/45">订单说明</div>
                          <div className="mt-3 text-sm whitespace-pre-wrap break-words text-white/85">
                            {detailRecord.description ||
                              detailRecord.prompt ||
                              "无"}
                          </div>
                        </div>

                        {detailSmartEditAgent && (
                          <div className="rounded-xl border border-sky-300/18 bg-sky-500/[0.08] p-4">
                            <div className="flex items-start justify-between gap-3">
                              <div>
                                <div className="text-xs text-sky-100/65">
                                  智能改图 Agent
                                </div>
                                <div className="mt-2 flex flex-wrap gap-2 text-xs text-sky-50/72">
                                  <span className="rounded-full border border-sky-200/18 bg-black/20 px-2.5 py-1">
                                    来源{" "}
                                    {detailSmartEditAgent.promptSource ||
                                      "unknown"}
                                  </span>
                                  <span className="rounded-full border border-sky-200/18 bg-black/20 px-2.5 py-1">
                                    模式{" "}
                                    {detailSmartEditAgent.mode === "tag"
                                      ? "标记"
                                      : detailSmartEditAgent.mode === "brush"
                                        ? "画笔"
                                        : detailSmartEditAgent.mode || "-"}
                                  </span>
                                  <span className="rounded-full border border-sky-200/18 bg-black/20 px-2.5 py-1">
                                    标记 {detailSmartEditAgent.regionCount ?? 0}{" "}
                                    个
                                  </span>
                                  <span className="rounded-full border border-sky-200/18 bg-black/20 px-2.5 py-1">
                                    比例{" "}
                                    {detailSmartEditAgent.requestedAspectRatio ||
                                      "auto"}{" "}
                                    {"->"}{" "}
                                    {detailSmartEditAgent.resolvedAspectRatio ||
                                      "-"}
                                  </span>
                                  <span className="rounded-full border border-sky-200/18 bg-black/20 px-2.5 py-1">
                                    目标{" "}
                                    {detailSmartEditAgent.editTarget ||
                                      "primary"}
                                  </span>
                                </div>
                              </div>
                              <div className="text-right text-[11px] leading-5 text-sky-100/45">
                                <div>
                                  {detailSmartEditAgent.agentName ||
                                    "material-editor-prompt-agent"}
                                </div>
                                <div>
                                  {detailSmartEditAgent.agentModel || "-"} /{" "}
                                  {detailSmartEditAgent.editModel || "-"}
                                </div>
                                <div className="max-w-[280px] truncate">
                                  {detailSmartEditAgent.editBaseUrl || "-"}
                                </div>
                              </div>
                            </div>

                            {detailSmartEditAgent.userInstruction && (
                              <div className="mt-4 rounded-lg border border-white/10 bg-black/20 p-3">
                                <div className="text-xs text-sky-100/50">
                                  用户原始要求
                                </div>
                                <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-white/82">
                                  {detailSmartEditAgent.userInstruction}
                                </div>
                              </div>
                            )}

                            {detailSmartEditAgent.summary && (
                              <div className="mt-3 rounded-lg border border-white/10 bg-black/20 p-3">
                                <div className="text-xs text-sky-100/50">
                                  Agent 摘要
                                </div>
                                <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-white/82">
                                  {detailSmartEditAgent.summary}
                                </div>
                              </div>
                            )}

                            {detailSmartEditAgent.finalPrompt && (
                              <div className="mt-3 rounded-lg border border-white/10 bg-black/30 p-3">
                                <div className="text-xs text-sky-100/50">
                                  最终提示词
                                </div>
                                <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-white/86">
                                  {detailSmartEditAgent.finalPrompt}
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {detailRecord.status === "失败" && (
                          <div className="rounded-xl border border-red-500/20 bg-red-500/10 p-4">
                            <div className="text-xs text-red-200/80">
                              失败原因
                            </div>
                            <div className="mt-2 text-sm text-red-100 break-words">
                              {getResultErrorMessage(detailRecord.resultData)}
                            </div>
                          </div>
                        )}

                        <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                          <div className="text-xs text-white/45">创建时间</div>
                          <div className="mt-2 text-sm">
                            {new Date(detailRecord.createdAt).toLocaleString(
                              "zh-CN",
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="space-y-4">
                        <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                          <div className="flex items-center justify-between">
                            <div className="text-xs text-white/45">
                              结果图片
                            </div>
                            <div className="text-xs text-white/35">
                              {detailResultImages.length || 0} 张
                            </div>
                          </div>
                          <div className="mt-3 grid grid-cols-2 gap-3">
                            {detailResultImages.length > 0 ? (
                              detailResultImages.map((url, index) => (
                                <Button
                                  type="button"
                                  key={`${url}-${index}`}
                                  onClick={() => {
                                    setPreviewImages(detailResultImages);
                                    setPreviewIndex(index);
                                  }}
                                  className="relative h-32 overflow-hidden rounded-xl border border-white/10 bg-black/30"
                                >
                                  <SafeImage
                                    src={url}
                                    alt={`结果 ${index + 1}`}
                                    fill
                                    sizes="(max-width: 768px) 50vw, 320px"
                                    className="object-cover"
                                  />
                                </Button>
                              ))
                            ) : (
                              <div className="col-span-2 rounded-xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-white/40">
                                暂无结果图
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="rounded-xl border border-white/10 bg-white/[0.04] p-4">
                          <div className="flex items-center justify-between">
                            <div className="text-xs text-white/45">
                              参考图片
                            </div>
                            <div className="text-xs text-white/35">
                              {detailRequestImages.length || 0} 张
                            </div>
                          </div>
                          <div className="mt-3 grid grid-cols-2 gap-3">
                            {detailRequestImages.length > 0 ? (
                              detailRequestImages.map((url, index) => (
                                <Button
                                  type="button"
                                  key={`${url}-${index}`}
                                  onClick={() => {
                                    setPreviewImages(detailRequestImages);
                                    setPreviewIndex(index);
                                  }}
                                  className="relative h-32 overflow-hidden rounded-xl border border-white/10 bg-black/30"
                                >
                                  <SafeImage
                                    src={url}
                                    alt={`参考 ${index + 1}`}
                                    fill
                                    sizes="(max-width: 768px) 50vw, 320px"
                                    className="object-cover"
                                  />
                                </Button>
                              ))
                            ) : (
                              <div className="col-span-2 rounded-xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-white/40">
                                无参考图
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    <details className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                      <summary className="cursor-pointer text-sm font-medium text-white/80">
                        查看原始请求参数
                      </summary>
                      <div className="mt-3 overflow-auto rounded-lg border border-white/8 bg-black/30 p-3">
                        <pre className="text-xs text-white/70">
                          {JSON.stringify(detailRecord.requestParams, null, 2)}
                        </pre>
                      </div>
                    </details>

                    <details className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                      <summary className="cursor-pointer text-sm font-medium text-white/80">
                        查看原始结果数据
                      </summary>
                      <div className="mt-3 overflow-auto rounded-lg border border-white/8 bg-black/30 p-3">
                        <pre className="text-xs text-white/70">
                          {JSON.stringify(detailRecord.resultData, null, 2)}
                        </pre>
                      </div>
                    </details>
                  </div>
                </div>
              </div>
            )}
          </div>
          </main>
        </div>
      </div>
    </>
  );
}
