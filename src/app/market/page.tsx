"use client";

import CloseButton from "@/components/ui/CloseButton";
import Button from "@/components/ui/Button";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Image, { type ImageLoaderProps, type ImageProps } from "next/image";
import { useRouter, useSearchParams } from "next/navigation";
import DiamondPaymentButton from "@/components/DiamondPaymentButton";
import { VipShield } from "@/components/VipAvatarBadge";
import { AccountIdentity } from "@/components/AccountIdentity";
import type { AccountProfile } from "@/lib/accountIdentity";
import DiamondAmount from "@/components/DiamondAmount";
import DiamondIcon from "@/components/DiamondIcon";
import MarketIcon from "@/components/MarketIcon";
import form from "@/components/FormDialog.module.css";
import MarketDialog from "./MarketDialog";
import styles from "./Market.module.css";
import { hasCompleteLayerList, marketLayerPreviewLimit } from "@/lib/marketLayerLimit";
import Navbar from "@/components/Navbar";
import Sidebar from "@/components/Sidebar";
import { quoteDiamonds, marketDiamondPrice, formatDiamonds } from "@/lib/diamondWallet";
import { useUser } from "@/contexts/UserContext";
import { showToast } from "@/lib/toast";
import {
  toUserFacingErrorFromUnknown,
  toUserFacingErrorMessage,
} from "@/lib/userFacingError";

type MarketTab = "market" | "purchased" | "mine" | "pending";

type MarketLayer = {
  id: string;
  name: string;
  visible: boolean;
  width: number;
  height: number;
  previewUrl?: string;
};

type MarketItem = {
  id: string;
  sellerId: string;
  sellerName?: string | null;
  sellerAccount?: AccountProfile;
  sourceOrderNumber?: string | null;
  previewImageUrl: string | null;
  thumbnailUrl?: string | null;
  title: string;
  description?: string | null;
  category: string;
  tags?: string[];
  priceCents?: number | null;
  pricePoints: number;
  status: "pending" | "approved" | "rejected" | "delisted";
  hasPsd: boolean;
  psdLayerCount: number;
  psdLayers?: MarketLayer[];
  psdPreviewFetched?: boolean;
  rejectionReason?: string | null;
  purchased?: boolean;
  purchaseCount?: number;
  orderNumber?: string | null;
  purchasedAt?: string | null;
  createdAt: string;
  similarityScore?: number;
  patternMatch?: boolean;
};

type ApiResponse<T> = {
  success?: boolean;
  message?: string;
  data?: T;
  total?: number;
  statusCounts?: Record<string, number>;
  searchId?: string;
  processing?: boolean;
  scanned?: number;
};

type MarketStats = {
  pendingCount: number;
};

type DirectMarketListingDraft = {
  imageFile: File | null;
  imagePreviewUrl: string;
  psdFile: File | null;
  title: string;
  description: string;
  category: string;
  tags: string;
  priceDiamonds: number;
};

const MARKET_PAGE_SIZE = 36;
const DIRECT_LISTING_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DIRECT_LISTING_MAX_PSD_BYTES = 120 * 1024 * 1024;
const MARKET_ITEM_STATUS_LABEL: Record<MarketItem["status"], string> = {
  pending: "待审核",
  approved: "已上架",
  rejected: "未通过",
  delisted: "已下架",
};

const DEFAULT_DIRECT_LISTING_DRAFT: DirectMarketListingDraft = {
  imageFile: null,
  imagePreviewUrl: "",
  psdFile: null,
  title: "",
  description:
    "适合手机壳铺货、商品展示和二次编辑使用。购买后可用于商品铺货，不可二次转售素材文件。",
  category: "手机壳图案",
  tags: "手机壳 彩绘 铺货",
  priceDiamonds: 1.25,
};

const minThumbnailSize = 110;
const maxThumbnailSize = 360;

const heroColumns = Array.from({ length: 9 }, (_, column) =>
  [column + 1, column + 10].map(index => `/assets/market-hero/thumbs/dev-market-${String(index).padStart(2, "0")}.webp`),
);

function imageSearchSummary(results: MarketItem[]) {
  if (!results.length) return "没有找到可推荐的素材";
  return results.some(item => item.patternMatch) ? "找到图案吻合的素材" : "未找到可靠同款，以下为相似推荐";
}

function MarketPrice({ cents, original }: { cents: number; original?: number }) {
  return <span className={styles.amount}>
    {original !== undefined && original > cents && <span className={styles.cardVip} title="VIP 九折" aria-label="VIP 九折" role="img"><VipShield /></span>}
    <DiamondAmount cents={cents}/>
    {original !== undefined && original > cents && <del className={styles.oldPrice}><span className="sr-only">原价</span><DiamondAmount cents={original}/></del>}
  </span>;
}

function MarketFileInfo({ id }: { id: string }) {
  type Info = { width: number; height: number; ppi: number | null; color: string };
  const [info, setInfo] = useState<Info | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/market/preview?id=${encodeURIComponent(id)}&kind=info`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        setInfo(await response.json());
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [id]);
  if (!info) return <p className={styles.terms} role="status">{failed ? "暂时无法读取原图规格" : "正在读取原图规格…"}</p>;
  return <dl className={styles.fileInfo} aria-label="原图规格">
    <div><dt>像素尺寸</dt><dd>{info.width} × {info.height} px</dd></div>
    <div><dt>像素密度</dt><dd>{info.ppi ? `${info.ppi} PPI` : "未标注"}</dd></div>
    <div><dt>颜色模式</dt><dd>{info.color}</dd></div>
  </dl>;
}

function listPrice(item: MarketItem) {
  return item.priceCents ?? marketDiamondPrice(item.pricePoints);
}

const passthroughImageLoader = ({ src }: ImageLoaderProps) => src;

function SafeImage({ alt, ...props }: Omit<ImageProps, "loader">) {
  return (
    <Image {...props} alt={alt} loader={passthroughImageLoader} unoptimized />
  );
}

async function parseJsonApiResponse<T>(
  response: Response,
  fallbackMessage: string,
): Promise<T> {
  const text = await response.text().catch(() => "");
  if (!text.trim()) {
    throw new Error(fallbackMessage);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(fallbackMessage);
  }
}

function getMarketItemStatusBadgeClass(status: MarketItem["status"]) {
  if (status === "approved") {
    return "border-emerald-300/20 bg-emerald-400/12 text-emerald-100";
  }
  if (status === "pending") {
    return "border-amber-300/20 bg-amber-400/12 text-amber-100";
  }
  if (status === "rejected") {
    return "border-red-300/20 bg-red-400/12 text-red-100";
  }
  return "border-white/10 bg-white/[0.08] text-white/48";
}

function formatDate(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

function clampNumber(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function getStableMarketImageRatio(seed: string) {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) % 997;
  }
  return [1.18, 1.28, 1.38, 1.5][hash % 4];
}

function getFileTitle(fileName: string) {
  return fileName
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .trim()
    .slice(0, 60);
}

function MarketPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const marketSectionRef = useRef<HTMLElement | null>(null);
  const browseSectionRef = useRef<HTMLDivElement | null>(null);
  const imageSearchInputRef = useRef<HTMLInputElement | null>(null);
  const imageSearchUrlRef = useRef("");
  const { user, isLoading, refreshUser } = useUser();
  const [activeTab, setActiveTab] = useState<MarketTab>("market");
  const [purchaseFilter, setPurchaseFilter] = useState<"all" | "bought" | "unbought">("all");
  const [mineStatus, setMineStatus] = useState<"all" | MarketItem["status"]>("all");
  const [keyword, setKeyword] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [statusCounts, setStatusCounts] = useState<Record<string,number>>({});
  const searchId = useRef("");
  const searchController = useRef<AbortController | null>(null);
  const [scanCount, setScanCount] = useState(0);
  const [items, setItems] = useState<MarketItem[]>([]);
  const [selectedItem, setSelectedItem] = useState<MarketItem | null>(null);
  const [removalItem, setRemovalItem] = useState<MarketItem | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [busyItemId, setBusyItemId] = useState("");
  const [pendingCount, setPendingCount] = useState(0);
  const [psdPreviewingItemId, setPsdPreviewingItemId] = useState("");
  const [psdPreviewErrorByItemId, setPsdPreviewErrorByItemId] = useState<
    Record<string, string>
  >({});
  const [selectedLayerPreviewId, setSelectedLayerPreviewId] =
    useState("source");
  const [purchaseCompletedItemId, setPurchaseCompletedItemId] = useState("");
  const [marketThumbnailSize, setMarketThumbnailSize] = useState(180);
  const [marketColumnCount, setMarketColumnCount] = useState(4);
  const [imageSearchActive, setImageSearchActive] = useState(false);
  const [imageSearchLoading, setImageSearchLoading] = useState(false);
  const [imageSearchPreviewUrl, setImageSearchPreviewUrl] = useState("");
  const [imageSearchFileName, setImageSearchFileName] = useState("");
  const [isImageSearchDragging, setIsImageSearchDragging] = useState(false);
  const [directListingDraft, setDirectListingDraft] =
    useState<DirectMarketListingDraft | null>(null);
  const [isSubmittingDirectListing, setIsSubmittingDirectListing] =
    useState(false);
  const [showMarketBackToTop, setShowMarketBackToTop] = useState(false);
  const [marketImageRatios, setMarketImageRatios] = useState<
    Record<string, number>
  >({});

  const marketThumbnailGap =
    marketThumbnailSize >= 300 ? 24 : marketThumbnailSize >= 240 ? 20 : 16;

  const tabs = useMemo(() => {
    const base: Array<{ key: MarketTab; label: string; count?: number }> = [
      { key: "market", label: "市场" },
    ];

    if (user?.id) {
      base.push(
        { key: "purchased", label: "已购" },
        { key: "mine", label: "我的上架" },
      );
    }

    if (user?.isAdmin) {
      base.push({ key: "pending", label: "待审核", count: pendingCount });
    }

    return base;
  }, [pendingCount, user?.id, user?.isAdmin]);

  const publicMarketLocked = !user?.id && activeTab === "market";
  const marketPurchase = activeTab === "market" && user?.id ? purchaseFilter : "all";
  const visibleItems = items;
  const filteredEmpty = marketPurchase !== "all" || (activeTab === "mine" && (mineStatus !== "all" || Boolean(keyword.trim())));

  const marketMasonryColumns = useMemo(() => {
    const displayColumnCount = marketColumnCount;
    const columns = Array.from(
      { length: displayColumnCount },
      () => [] as MarketItem[],
    );
    visibleItems.forEach((item, index) => {
      columns[index % displayColumnCount].push(item);
    });
    return columns;
  }, [visibleItems, marketColumnCount]);

  useEffect(() => {
    if (isLoading || !user?.id) return;
    void refreshUser();
  }, [isLoading, refreshUser, user?.id]);

  const requireLogin = useCallback(
    (next = "/market") => {
      showToast("登录后可继续使用完整图市功能", "info");
      router.push(`/login?next=${encodeURIComponent(next)}`);
    },
    [router],
  );

  useEffect(() => {
    if (user?.id && searchParams.get("tab") === "mine") setActiveTab("mine");
    if (user?.isAdmin && searchParams.get("tab") === "pending") {
      setActiveTab("pending");
    }
  }, [searchParams, user?.id, user?.isAdmin]);

  useEffect(() => {
    if (!user?.id && activeTab !== "market") {
      setActiveTab("market");
    }
  }, [activeTab, user?.id]);

  const requestedItem = searchParams.get("item");
  const openedLink = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedItem) { openedLink.current = null; return; }
    if (!user?.id || openedLink.current === requestedItem) return;
    const mode = searchParams.get("tab") || "approved";
    const controller = new AbortController();
    const params = new URLSearchParams({ id: requestedItem, mode });
    void (async () => {
      try {
        const response = await fetch('/api/market/listings?' + params, { signal: controller.signal });
        const result = await parseJsonApiResponse<ApiResponse<MarketItem[]>>(response, "读取素材失败");
        if (controller.signal.aborted) return;
        const target = result.data?.[0];
        if (!response.ok || !target) throw new Error(result.message || "素材已不可查看");
        openedLink.current = requestedItem;
        setSelectedLayerPreviewId("source");
        setSelectedItem(target);
      } catch (error) {
        if (!controller.signal.aborted) showToast(toUserFacingErrorFromUnknown(error, "读取素材失败"), "error");
      }
    })();
    return () => controller.abort();
  }, [requestedItem, searchParams, user?.id]);
  const loadMarketStats = useCallback(async () => {
    if (!user?.isAdmin) {
      setPendingCount(0);
      return;
    }

    try {
      const response = await fetch("/api/market/stats", {
        credentials: "include",
      });
      const data = await parseJsonApiResponse<ApiResponse<MarketStats>>(
        response,
        "加载图市统计失败",
      );
      if (response.ok && data.success) {
        setPendingCount(Number(data.data?.pendingCount || 0));
      }
    } catch {
      setPendingCount(0);
    }
  }, [user?.isAdmin]);

  const listingRequest = useRef(0);
  const serverKeyword = keyword.trim();
  const loadItems = useCallback(async (nextPage = 1) => {
    const request = ++listingRequest.current;
    setLoading(true);
    try {
      const mode = activeTab === "market" ? "approved" : activeTab;
      const params = new URLSearchParams({ mode, page: String(nextPage), pageSize: String(MARKET_PAGE_SIZE) });
      if (activeTab === "mine" && mineStatus !== "all") params.set("status", mineStatus);
      if (marketPurchase !== "all") params.set("purchase", marketPurchase);
      if (serverKeyword) params.set("keyword", serverKeyword);
      const response = await fetch(
        `/api/market/listings?${params.toString()}`,
        { credentials: "include" },
      );
      const data = await parseJsonApiResponse<ApiResponse<MarketItem[]>>(
        response,
        "加载图市失败",
      );
      if (!response.ok || !data.success || !Array.isArray(data.data)) {
        throw new Error(toUserFacingErrorMessage(data.message, "加载图市失败"));
      }
      if (request !== listingRequest.current) return;
      setItems(data.data);
      setTotal(data.total ?? data.data.length);
      setPage(nextPage);
      setStatusCounts(data.statusCounts ?? {});
    } catch (error) {
      if (request !== listingRequest.current) return;
      showToast(toUserFacingErrorFromUnknown(error, "加载图市失败"), "error");
      setItems([]);
      setTotal(0);
    } finally {
      if (request === listingRequest.current) setLoading(false);
    }
  }, [activeTab, serverKeyword, marketPurchase, mineStatus, user?.id]);

  const resetImageSearchState = useCallback(() => {
    searchController.current?.abort();
    searchId.current = "";
    setScanCount(0);
    setImageSearchPreviewUrl((current) => {
      if (current) URL.revokeObjectURL(current);
      return "";
    });
    setImageSearchFileName("");
    setImageSearchActive(false);
    setImageSearchLoading(false);
    if (imageSearchInputRef.current) {
      imageSearchInputRef.current.value = "";
    }
  }, []);

  const clearImageSearch = useCallback(() => {
    resetImageSearchState();
  }, [resetImageSearchState]);

  const runKeywordSearch = useCallback(() => {
    resetImageSearchState();
    if (!imageSearchActive) void loadItems();
  }, [imageSearchActive, loadItems, resetImageSearchState]);

  const scrollToBrowseMarket = useCallback(() => {
    browseSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const scrollToMarketTop = () => window.scrollTo({ top: 0, behavior: "smooth" });

  const openMarketListingEntry = useCallback(() => {
    if (!user?.id) {
      requireLogin("/market");
      return;
    }

    resetImageSearchState();
    setDirectListingDraft({ ...DEFAULT_DIRECT_LISTING_DRAFT });
  }, [requireLogin, resetImageSearchState, user?.id]);

  const closeDirectListingDialog = useCallback(() => {
    setDirectListingDraft((current) => {
      if (current?.imagePreviewUrl) {
        URL.revokeObjectURL(current.imagePreviewUrl);
      }
      return null;
    });
    setIsSubmittingDirectListing(false);
  }, []);

  const setDirectListingImage = useCallback((file: File | null) => {
    if (!file) return;
    const isImage =
      file.type.startsWith("image/") ||
      /\.(png|jpe?g|webp|gif)$/i.test(file.name);
    if (!isImage) {
      showToast("请上传 PNG、JPG、WebP 或 GIF 图片", "error");
      return;
    }
    if (file.size > DIRECT_LISTING_MAX_IMAGE_BYTES) {
      showToast("上架图片需小于 10MB", "error");
      return;
    }

    const nextPreviewUrl = URL.createObjectURL(file);
    setDirectListingDraft((current) => {
      if (!current) {
        URL.revokeObjectURL(nextPreviewUrl);
        return current;
      }
      if (current.imagePreviewUrl) {
        URL.revokeObjectURL(current.imagePreviewUrl);
      }
      return {
        ...current,
        imageFile: file,
        imagePreviewUrl: nextPreviewUrl,
        title: current.title.trim() ? current.title : getFileTitle(file.name),
      };
    });
  }, []);

  const setDirectListingPsd = useCallback((file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".psd")) {
      showToast("只支持上传 PSD 文件", "error");
      return;
    }
    if (file.size <= 0 || file.size > DIRECT_LISTING_MAX_PSD_BYTES) {
      showToast("PSD 文件需小于 120MB", "error");
      return;
    }
    setDirectListingDraft((current) =>
      current ? { ...current, psdFile: file } : current,
    );
  }, []);

  const submitDirectListing = useCallback(async () => {
    if (!user?.id) {
      requireLogin("/market");
      return;
    }
    if (!directListingDraft?.imageFile) {
      showToast("请先上传要上架的图片", "error");
      return;
    }

    const title = directListingDraft.title.trim();
    const priceCents = Math.round(directListingDraft.priceDiamonds * 100);
    if (!title) {
      showToast("请填写素材标题", "error");
      return;
    }
    if (!Number.isSafeInteger(priceCents) || priceCents < 1 || priceCents > 999900) {
      showToast("请输入 0.01 至 9999 钻的售价", "error");
      return;
    }

    setIsSubmittingDirectListing(true);
    try {
      const formData = new FormData();
      formData.append("imageFile", directListingDraft.imageFile);
      formData.append("title", title);
      formData.append("description", directListingDraft.description.trim());
      formData.append("category", directListingDraft.category.trim() || "手机壳图案");
      formData.append("tags", directListingDraft.tags.trim());
      formData.append("priceCents", String(priceCents));
      if (directListingDraft.psdFile) {
        formData.append("psdMode", "upload");
        formData.append("psdFile", directListingDraft.psdFile);
      } else {
        formData.append("psdMode", "none");
      }

      const response = await fetch("/api/market/listings", {
        method: "POST",
        credentials: "include",
        body: formData,
      });
      const data = await parseJsonApiResponse<ApiResponse<MarketItem>>(
        response,
        "提交上架失败",
      );
      if (!response.ok || !data.success || !data.data) {
        throw new Error(toUserFacingErrorMessage(data.message, "提交上架失败"));
      }

      showToast("已提交审核，审核通过后会展示到图市", "success");
      closeDirectListingDialog();
      setActiveTab("mine");
      setItems((current) => [
        data.data as MarketItem,
        ...current.filter((item) => item.id !== data.data?.id),
      ]);
      window.dispatchEvent(new CustomEvent("marketPendingChanged"));
      void loadMarketStats();
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (error) {
      showToast(toUserFacingErrorFromUnknown(error, "提交上架失败"), "error");
    } finally {
      setIsSubmittingDirectListing(false);
    }
  }, [
    closeDirectListingDialog,
    directListingDraft,
    loadMarketStats,
    requireLogin,
    user?.id,
  ]);

  const runImageSearch = useCallback(
    async (source: File | string, sourceName = "") => {
      if (source instanceof File && !source.type.startsWith("image/")) {
        showToast("请选择图片文件", "error");
        return;
      }
      if (source instanceof File && source.size > 12 * 1024 * 1024) {
        showToast("参考图片需小于 12MB", "error");
        return;
      }

      searchController.current?.abort();
      const controller = new AbortController();
      searchController.current = controller;
      searchId.current = "";
      listingRequest.current++;
      setScanCount(0);
      setActiveTab("market");
      setImageSearchLoading(true);
      setLoading(true);
      setImageSearchActive(true);
      setImageSearchFileName(source instanceof File ? source.name : sourceName || "图库素材");
      setImageSearchPreviewUrl((current) => {
        if (current) URL.revokeObjectURL(current);
        return source instanceof File ? URL.createObjectURL(source) : source;
      });

      try {
        const formData = new FormData();
        if (source instanceof File) formData.append("image", source);
        else formData.append("imageUrl", source);
        if (keyword.trim()) formData.append("keyword", keyword.trim());
        formData.set("purchase", purchaseFilter);
        let response = await fetch("/api/market/image-search", {
          signal: controller.signal,
          method: "POST",
          credentials: "include",
          body: formData,
        });
        let data = await parseJsonApiResponse<ApiResponse<MarketItem[]>>(response, "以图搜图失败");
        while (response.ok && data.processing && data.searchId && !controller.signal.aborted) {
          setScanCount(data.scanned ?? 0);
          const params = new URLSearchParams({ searchId: data.searchId, purchase: purchaseFilter });
          response = await fetch('/api/market/image-search?' + params, { signal: controller.signal });
          data = await parseJsonApiResponse<ApiResponse<MarketItem[]>>(response, "以图搜图失败");
        }
        if (controller.signal.aborted) return;
        if (!response.ok || !data.success || !Array.isArray(data.data)) {
          throw new Error(
            toUserFacingErrorMessage(data.message, "以图搜图失败"),
          );
        }
        searchId.current = data.searchId || "";
        setTotal(data.total ?? data.data.length);
        setPage(1);
        setItems(data.data);
        showToast(
          imageSearchSummary(data.data),
          data.data.length > 0 ? "success" : "info",
        );
        setTimeout(() => {
          scrollToBrowseMarket();
        }, 120);
      } catch (error) {
        if (controller.signal.aborted) return;
        showToast(toUserFacingErrorFromUnknown(error, "以图搜图失败"), "error");
        resetImageSearchState();
      } finally {
        if (searchController.current !== controller || controller.signal.aborted) return;
        setImageSearchLoading(false);
        setLoading(false);
        if (imageSearchInputRef.current) {
          imageSearchInputRef.current.value = "";
        }
      }
    },
    [keyword, purchaseFilter, resetImageSearchState, scrollToBrowseMarket],
  );

  const loadImagePage = useCallback(async (nextPage: number, filter: string) => {
    const id = searchId.current;
    if (!id) return;
    const request = ++listingRequest.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({ searchId: id, page: String(nextPage), purchase: filter });
      const response = await fetch('/api/market/image-search?' + params);
      const data = await parseJsonApiResponse<ApiResponse<MarketItem[]>>(response, "读取搜索结果失败");
      if (request !== listingRequest.current || id !== searchId.current) return;
      if (!response.ok || !data.data) throw new Error(data.message || "读取搜索结果失败");
      setItems(data.data);
      setPage(nextPage);
      setTotal(data.total ?? data.data.length);
    } catch (error) {
      if (request === listingRequest.current && id === searchId.current) showToast(toUserFacingErrorFromUnknown(error, "读取搜索结果失败"), "error");
    } finally {
      if (request === listingRequest.current && id === searchId.current) setLoading(false);
    }
  }, []);

  useEffect(() => () => searchController.current?.abort(), []);
  useEffect(() => {
    const imageUrl = searchParams.get("searchImage");
    if (isLoading || !imageUrl || imageSearchUrlRef.current === imageUrl) return;
    imageSearchUrlRef.current = imageUrl;
    void runImageSearch(imageUrl, "图库素材");
  }, [isLoading, runImageSearch, searchParams]);

  useEffect(() => {
    const handleScroll = () => {
      setShowMarketBackToTop(window.scrollY > 420);
    };

    handleScroll();
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  const rememberMarketImageRatio = useCallback(
    (itemId: string, image: HTMLImageElement) => {
      if (!image.naturalWidth || !image.naturalHeight) return;
      const nextRatio = clampNumber(
        image.naturalHeight / image.naturalWidth,
        0.72,
        1.9,
      );
      setMarketImageRatios((current) => {
        const currentRatio = current[itemId];
        if (currentRatio && Math.abs(currentRatio - nextRatio) < 0.02)
          return current;
        return { ...current, [itemId]: nextRatio };
      });
    },
    [],
  );

  useEffect(() => {
    if (imageSearchActive || imageSearchLoading || isLoading) return;
    const timer = setTimeout(() => { void loadItems(); }, 150);
    return () => clearTimeout(timer);
  }, [imageSearchActive, imageSearchLoading, isLoading, loadItems]);

  useEffect(() => {
    return () => {
      if (imageSearchPreviewUrl) {
        URL.revokeObjectURL(imageSearchPreviewUrl);
      }
    };
  }, [imageSearchPreviewUrl]);

  useEffect(() => {
    return () => {
      if (directListingDraft?.imagePreviewUrl) {
        URL.revokeObjectURL(directListingDraft.imagePreviewUrl);
      }
    };
  }, [directListingDraft?.imagePreviewUrl]);

  useEffect(() => {
    void loadMarketStats();
  }, [loadMarketStats]);

  useEffect(() => {
    const stored = localStorage.getItem("market:thumbnail-size:v2");
    if (!stored) return;
    const parsed = Number(stored);
    if (Number.isFinite(parsed)) {
      queueMicrotask(() => {
        setMarketThumbnailSize(clampNumber(parsed, minThumbnailSize, maxThumbnailSize));
      });
    }
  }, []);

  useEffect(() => {
    localStorage.setItem(
      "market:thumbnail-size:v2",
      String(marketThumbnailSize),
    );
  }, [marketThumbnailSize]);

  useEffect(() => {
    const updateColumnCount = () => {
      const containerWidth =
        marketSectionRef.current?.clientWidth || window.innerWidth - 260;
      const usableWidth = Math.max(320, containerWidth - 16);
      const nextCount = clampNumber(
        Math.floor(usableWidth / (marketThumbnailSize + marketThumbnailGap)),
        2,
        14,
      );
      setMarketColumnCount(nextCount);
    };

    updateColumnCount();
    window.addEventListener("resize", updateColumnCount);
    return () => window.removeEventListener("resize", updateColumnCount);
  }, [marketThumbnailGap, marketThumbnailSize]);

  const pendingPsdPreviews = useRef(new Set<string>());
  const requestPsdPreview = useCallback(
    async (item: MarketItem, force = false) => {
      if (!item.hasPsd) return;
      if (pendingPsdPreviews.current.has(item.id) || (!force && (hasCompleteLayerList(item) || item.psdPreviewFetched))) return;
      pendingPsdPreviews.current.add(item.id);

      setPsdPreviewingItemId(item.id);
      setPsdPreviewErrorByItemId((current) => ({ ...current, [item.id]: "" }));

      try {
        const response = await fetch("/api/market/psd-preview", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itemId: item.id }),
        });
        const data = await parseJsonApiResponse<ApiResponse<MarketItem>>(
          response,
          "PSD 图层预览生成失败",
        );
        if (!response.ok || !data.success || !data.data) {
          throw new Error(
            toUserFacingErrorMessage(data.message, "PSD 图层预览生成失败"),
          );
        }

        setItems((current) =>
          current.map((entry) =>
            entry.id === item.id ? { ...entry, ...data.data, psdPreviewFetched: true } : entry,
          ),
        );
        setSelectedItem((current) =>
          current?.id === item.id ? { ...current, ...data.data, psdPreviewFetched: true } : current,
        );
      } catch (error) {
        const message = toUserFacingErrorFromUnknown(
          error,
          "PSD 图层预览生成失败",
        );
        setPsdPreviewErrorByItemId((current) => ({
          ...current,
          [item.id]: message,
        }));
        showToast(message, "error");
      } finally {
        pendingPsdPreviews.current.delete(item.id);
        setPsdPreviewingItemId(current => current === item.id ? "" : current);
      }
    },
    [],
  );

  useEffect(() => {
    if (!selectedItem?.hasPsd) return;
    if (hasCompleteLayerList(selectedItem) || selectedItem.psdPreviewFetched) return;
    if (psdPreviewErrorByItemId[selectedItem.id]) return;
    void requestPsdPreview(selectedItem);
  }, [psdPreviewErrorByItemId, requestPsdPreview, selectedItem]);

  useEffect(() => {
    setSelectedLayerPreviewId("source");
  }, [selectedItem?.id]);

  const quoteItem = useCallback((item: MarketItem) => quoteDiamonds(listPrice(item), user?.ordinaryCents || 0, user?.vipCents || 0, true), [user?.ordinaryCents, user?.vipCents]);

  const purchaseItem = useCallback(
    async (item: MarketItem) => {
      const quote = quoteItem(item);
      if (!quote.affordable) return showToast("钻石余额不足，请前往充值中心", "error");
      setBusyItemId(item.id);
      try {
        const response = await fetch("/api/market/purchase", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itemId: item.id, expectedCents: quote.payable }),
        });
        const data = await parseJsonApiResponse<
          ApiResponse<{ paidCents: number }>
        >(response, "购买失败");
        if (!response.ok || !data.success || !data.data) {
          await refreshUser();
          throw new Error(toUserFacingErrorMessage(data.message, "购买失败"));
        }
        await refreshUser();
        showToast("购买成功，可直接下载素材", "success");
        if (imageSearchActive && marketPurchase === "unbought") await loadImagePage(1, marketPurchase);
        if (!imageSearchActive) await loadItems();
        setItems((current) =>
          current.map((entry) =>
            entry.id === item.id ? { ...entry, purchased: true } : entry,
          ),
        );
        setPurchaseCompletedItemId(item.id);
        setSelectedItem((current) =>
          current?.id === item.id ? { ...current, purchased: true } : current,
        );
      } catch (error) {
        showToast(toUserFacingErrorFromUnknown(error, "购买失败"), "error");
      } finally {
        setBusyItemId("");
      }
    },
    [imageSearchActive, loadImagePage, loadItems, marketPurchase, quoteItem, refreshUser],
  );

  const downloadItem = useCallback(
    async (item: MarketItem, type: "image" | "psd") => {
      setBusyItemId(`${item.id}-${type}`);
      try {
        const params = new URLSearchParams({ itemId: item.id, type });
        const response = await fetch(
          `/api/market/download?${params.toString()}`,
          { credentials: "include" },
        );
        const data = await parseJsonApiResponse<ApiResponse<{ url: string }>>(
          response,
          "下载失败",
        );
        if (!response.ok || !data.success || !data.data?.url) {
          throw new Error(toUserFacingErrorMessage(data.message, "下载失败"));
        }
        window.open(data.data.url, "_blank", "noopener,noreferrer");
      } catch (error) {
        showToast(toUserFacingErrorFromUnknown(error, "下载失败"), "error");
      } finally {
        setBusyItemId("");
      }
    },
    [],
  );

  const reviewItem = useCallback(
    async (item: MarketItem, status: "approved" | "rejected") => {
      setBusyItemId(item.id);
      try {
        const rejectionReason =
          status === "rejected"
            ? window.prompt("请输入驳回原因", "质量或版权信息不符合上架要求") ||
              ""
            : "";
        const response = await fetch("/api/market/listings", {
          method: "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: item.id, status, rejectionReason }),
        });
        const data = await parseJsonApiResponse<ApiResponse<MarketItem>>(
          response,
          "审核失败",
        );
        if (!response.ok || !data.success) {
          throw new Error(toUserFacingErrorMessage(data.message, "审核失败"));
        }
        showToast(status === "approved" ? "已通过审核" : "已驳回", "success");
        await loadItems();
        void loadMarketStats();
        window.dispatchEvent(new CustomEvent("marketPendingChanged"));
        setSelectedItem(null);
      } catch (error) {
        showToast(toUserFacingErrorFromUnknown(error, "审核失败"), "error");
      } finally {
        setBusyItemId("");
      }
    },
    [loadItems],
  );

  const confirmListingRemoval = useCallback(
    async (item: MarketItem) => {
      const deleting = item.status === "delisted";
      const failure = deleting ? "删除失败" : "下架失败";
      setBusyItemId(item.id);
      try {
        const response = await fetch("/api/market/listings", {
          method: deleting ? "DELETE" : "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(deleting ? { id: item.id, confirmDelete: true } : { id: item.id, status: "delisted" }),
        });
        const result = await parseJsonApiResponse<ApiResponse<MarketItem>>(response, failure);
        if (!response.ok || !result.success) throw new Error(toUserFacingErrorMessage(result.message, failure));
        if (deleting) {
          setItems(current => current.filter(entry => entry.id !== item.id));
          setSelectedItem(current => current?.id === item.id ? null : current);
        } else {
          const updated = { ...item, ...result.data, status: "delisted" as const };
          setItems(current => current.map(entry => entry.id === item.id ? updated : entry));
          setSelectedItem(current => current?.id === item.id ? { ...current, ...updated } : current);
        }
        setRemovalItem(null);
        showToast(deleting ? "已删除上架记录" : "已下架", "success");
        await loadItems();
        void loadMarketStats();
      } catch (error) {
        showToast(toUserFacingErrorFromUnknown(error, failure), "error");
      } finally {
        setBusyItemId("");
      }
    },
    [loadItems, loadMarketStats],
  );

  const removalAction = removalItem?.status === "delisted" ? "删除" : "下架";

  const canDownloadSelected =
    selectedItem &&
    (selectedItem.purchased || selectedItem.sellerId === user?.id);
  const canPurchaseSelected = Boolean(
    selectedItem &&
    selectedItem.status === "approved" &&
    !selectedItem.purchased &&
    selectedItem.sellerId !== user?.id,
  );
  const canRemoveSelected = Boolean(
    selectedItem &&
      selectedItem.sellerId === user?.id,
  );

  const selectedLayer = selectedItem?.psdLayers?.find(layer => layer.id === selectedLayerPreviewId);
  const previewUrl = selectedLayer ? selectedLayer.previewUrl : selectedItem?.previewImageUrl
    && selectedItem.previewImageUrl + (canDownloadSelected ? "&owned=1" : "");
  const previewTitle = selectedLayer?.name ?? "整图预览";
  const wholeThumbnail = selectedItem?.thumbnailUrl || selectedItem?.previewImageUrl;
  const layerCount = selectedItem?.psdLayerCount || selectedItem?.psdLayers?.length || 0;
  const payable = selectedItem ? quoteItem(selectedItem).payable : 0;

  return (
    <div className={styles.page}>
      <div>
        <Navbar />
        <Sidebar activeTab="market" onTabChange={() => undefined} />
        <main className={styles.main}>
          <section ref={marketSectionRef}>
            {activeTab === "market" && <header className={styles.hero}
              onDragOver={event => { event.preventDefault(); setIsImageSearchDragging(true); }}
              onDragLeave={() => setIsImageSearchDragging(false)}
              onDrop={event => {
                event.preventDefault();
                setIsImageSearchDragging(false);
                const file = event.dataTransfer.files[0];
                if (file) void runImageSearch(file);
              }}>
              <div className={styles.heroArt} aria-hidden="true">
                {heroColumns.map(column => <div key={column[0]}>
                  {column.map(url => <img key={url} src={url} alt="" decoding="async" />)}
                </div>)}
              </div>
              <div className={styles.heroCopy}>
                <h1>图市</h1>
                <p>上传手机壳商品图，查找相似图案和分层 PSD。</p>
                <Button variant="primary" type="button" className={styles.upload} data-dragging={isImageSearchDragging}
                  disabled={imageSearchLoading} onClick={() => imageSearchInputRef.current?.click()}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 15V3m-5 5 5-5 5 5M4 16v4h16v-4"/></svg>
                  {imageSearchLoading ? "正在识别图案…" : isImageSearchDragging ? "松开图片搜索" : "选择图片搜索"}
                </Button>
              </div>
            </header>}
            <div ref={browseSectionRef} data-market-browse="true" className={styles.browse}>
              <div data-market-toolbar="true" data-active-market={activeTab === "market"} className={styles.toolbar}>
                <div className={styles.tabs} role="group" aria-label="素材分类">
                  {tabs.map(tab => <Button key={tab.key} type="button" className={styles.tab} aria-pressed={tab.key === activeTab}
                    onClick={() => {
                      if (imageSearchActive || imageSearchLoading) resetImageSearchState();
                      setActiveTab(tab.key);
                    }}>
                    {tab.label}
                    {Boolean(tab.count) && <span className="rounded bg-amber-300/15 px-1.5 text-xs text-amber-200">{tab.count}</span>}
                  </Button>)}
                </div>
                <div className={styles.quickActions} role="group" aria-label="图市快捷操作">
                  <Button type="button" onClick={openMarketListingEntry} aria-label="上架卖图" title="上架卖图">
                    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 16V4m-5 5 5-5 5 5M4 15v5h16v-5" /></svg>
                  </Button>
                  {showMarketBackToTop && <Button type="button" onClick={scrollToMarketTop} aria-label="回到图市顶部" title="回到顶部">
                    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 20V7m-5 5 5-5 5 5M5 3h14" /></svg>
                  </Button>}
                </div>
                <div className={styles.tools}>
                  <form className={styles.search} role="search" onSubmit={event => { event.preventDefault(); runKeywordSearch(); }}>
                    <input aria-label="搜索素材" value={keyword} onChange={event => setKeyword(event.target.value)} placeholder="搜索标题、分类、描述" />
                    <Button type="submit" aria-label="搜索">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg>
                    </Button>
                  </form>
                  <input ref={imageSearchInputRef} type="file" accept="image/*" hidden
                    onChange={event => { const file = event.target.files?.[0]; if (file) void runImageSearch(file); }} />
                  <Button variant="secondary" type="button" className={styles.button} disabled={imageSearchLoading} onClick={() => imageSearchInputRef.current?.click()}>
                    <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M10 19H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v5M3 15l5-5 4 4" />
                      <circle cx="14" cy="7" r="1" /><circle cx="16" cy="16" r="4" /><path d="m19 19 3 3" />
                    </svg>
                    以图搜图
                  </Button>
                  <label className={styles.density}>缩略图
                    <input aria-label="缩略图大小" className={styles.sizeRange} type="range" min={minThumbnailSize} max={maxThumbnailSize} step="10" value={marketThumbnailSize}
                      onChange={event => setMarketThumbnailSize(Number(event.target.value))} />
                  </label>
                </div>
              </div>
              {activeTab === "market" && user?.id && <div role="group" aria-label="购买状态筛选" className={styles.statusFilters}>
                {([["all", "全部"], ["bought", "已购"], ["unbought", "未购"]] as const).map(([value, label]) =>
                  <Button key={value} type="button" aria-pressed={purchaseFilter === value} disabled={imageSearchLoading} onClick={() => { setPurchaseFilter(value); if (imageSearchActive) void loadImagePage(1, value); }}>{label}</Button>)}
              </div>}
              {activeTab === "mine" && <div role="group" aria-label="上架状态筛选" className={styles.statusFilters}>
                {(["all", "pending", "approved", "rejected", "delisted"] as const).map(status => {
                  const count = statusCounts[status] ?? 0;
                  return <Button key={status} type="button" aria-pressed={mineStatus === status} onClick={() => setMineStatus(status)}>
                    {status === "all" ? "全部" : MARKET_ITEM_STATUS_LABEL[status]}<span>{loading ? "…" : count}</span>
                  </Button>;
                })}
              </div>}
              {imageSearchActive ? (
                <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-[1.3rem] border border-cyan-300/14 bg-cyan-300/[0.055] px-3 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl border border-white/10 bg-black/35">
                      {imageSearchPreviewUrl ? (
                        <img
                          src={imageSearchPreviewUrl}
                          alt="以图搜图参考图"
                          className="h-full w-full object-cover"
                        />
                      ) : null}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-cyan-50">
                        {imageSearchLoading
                          ? (scanCount ? `已比对 ${scanCount} 个素材` : "正在识别主图里的手机壳图案")
                          : imageSearchSummary(items)}
                      </p>
                      <p className="mt-1 truncate text-xs text-cyan-100/42">
                        {imageSearchFileName || "电商主图"}
                        {keyword.trim() ? ` / 关键词：${keyword.trim()}` : ""}
                      </p>
                    </div>
                  </div>
                  <Button
                    type="button"
                    onClick={clearImageSearch}
                    className="rounded-full border border-white/12 bg-white/[0.055] px-3 py-1.5 text-xs text-white/60 transition hover:bg-white/[0.1] hover:text-white"
                  >
                    清除图搜
                  </Button>
                </div>
              ) : null}

              {loading ? (
                <div
                  className={styles.grid}
                  style={{ gap: marketThumbnailGap, gridTemplateColumns: `repeat(${marketColumnCount}, minmax(0, 1fr))` }}
                >
                  {Array.from(
                    { length: marketColumnCount },
                    (_, columnIndex) => (
                      <div
                        key={`market-skeleton-column-${columnIndex}`}
                        className="min-w-0 space-y-5"
                      >
                        {Array.from({ length: 2 }, (_, itemIndex) => (
                          <div
                            key={`market-skeleton-card-${columnIndex}-${itemIndex}`}
                            className="relative overflow-hidden rounded-[1.35rem] border border-white/8 bg-white/[0.05]"
                            style={{
                              height: Math.max(
                                180,
                                Math.min(
                                  420,
                                  marketThumbnailSize *
                                    (0.86 +
                                      ((columnIndex + itemIndex) % 3) * 0.2),
                                ),
                              ),
                            }}
                          >
                            <div className="absolute inset-0 animate-pulse bg-[linear-gradient(110deg,transparent,rgba(255,255,255,0.08),transparent)]" />
                          </div>
                        ))}
                      </div>
                    ),
                  )}
                </div>
              ) : visibleItems.length === 0 ? (
                <div className="rounded-[2rem] border border-white/10 bg-white/[0.035] px-8 py-16 text-center">
                  <p className="text-lg font-medium text-white/70">{filteredEmpty ? "没有符合筛选条件的素材" : "暂无素材"}</p>
                  <p className="mt-2 text-sm text-white/40">
                    {filteredEmpty ? <Button type="button" className="text-violet-200" onClick={() => { setMineStatus("all"); setPurchaseFilter("all"); setKeyword(""); }}>清除筛选</Button> : "可以从订单结果图点击“上架”提交到图市。"}
                  </p>
                </div>
              ) : (
                <div
                  className={styles.grid}
                  style={{ gap: marketThumbnailGap, gridTemplateColumns: `repeat(${marketColumnCount}, minmax(0, 1fr))` }}
                >
                  {marketMasonryColumns.map((column, columnIndex) => (
                    <div
                      key={`market-column-${columnIndex}`}
                      className="min-w-0 space-y-5"
                    >
                      {column.map((item) => {
                        const imageUrl =
                          item.thumbnailUrl || item.previewImageUrl;
                        const imageRatio =
                          marketImageRatios[item.id] ??
                          getStableMarketImageRatio(item.id);
                        const showListingStatus = activeTab === "mine";
                        const canRemoveCard =
                          showListingStatus &&
                          item.sellerId === user?.id;
                        const original = listPrice(item);
                        const cardPrice = item.status === "approved" && !item.purchased && item.sellerId !== user?.id
                          ? quoteItem(item).payable : original;
                        const openItemDetail = () => {
                          if (!user?.id) {
                            requireLogin(`/market?item=${item.id}`);
                            return;
                          }
                          setSelectedLayerPreviewId("source");
                          setSelectedItem(item);
                        };

                        return (
                          <article key={item.id} className={styles.card}>
                            <Button type="button" onClick={openItemDetail} className={styles.cardOpen}
                              aria-label={`查看${item.title}，${cardPrice < original ? "VIP 九折，" : ""}${formatDiamonds(cardPrice)} 钻石${showListingStatus ? `，已售 ${item.purchaseCount ?? 0} 次` : ""}`}>
                              <div className={styles.cardImage} style={{ aspectRatio: `${1 / imageRatio}` }}>
                                {imageUrl && <img src={imageUrl} alt="" loading="lazy" decoding="async"
                                  onLoad={event => rememberMarketImageRatio(item.id, event.currentTarget)} />}
                                {item.hasPsd && <span className={`${styles.imageBadge} left-2 top-2`}>
                                  PSD{item.psdLayerCount ? ` · ${item.psdLayerCount} 层` : ""}
                                </span>}
                                {item.purchased && activeTab !== "purchased" && <span className={`${styles.imageBadge} right-2 top-2`}>已购</span>}
                                {typeof item.similarityScore === "number" && <span className={`${styles.imageBadge} bottom-2 left-2`}>{item.patternMatch ? "图案吻合" : "相似推荐"}</span>}
                              </div>
                              <div className={styles.cardInfo}>
                                <h3>{item.title}</h3>
                                <div className={styles.cardMeta}>
                                  <span className={styles.byline}>{showListingStatus ? `已售 ${item.purchaseCount ?? 0} 次` : <AccountIdentity account={item.sellerAccount ?? {name:item.sellerName || "创作者"}} size={20}/>}</span>
                                  <span className="inline-flex text-xs"><MarketPrice cents={cardPrice} original={original} /></span>
                                </div>
                              </div>
                            </Button>
                            {showListingStatus && <div className="mx-2.5 flex items-center justify-between border-t border-white/10 py-2">
                              <span className={`rounded-md border px-2 py-0.5 text-[11px] ${getMarketItemStatusBadgeClass(item.status)}`}>{MARKET_ITEM_STATUS_LABEL[item.status]}</span>
                              {canRemoveCard && <Button type="button" onClick={() => setRemovalItem(item)} disabled={busyItemId === item.id}
                                className="rounded px-1.5 py-1 text-xs text-rose-200 hover:bg-white/10">{item.status === "delisted" ? "删除" : "下架"}</Button>}
                            </div>}
                          </article>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}

              {!loading && total > MARKET_PAGE_SIZE && !publicMarketLocked && (
                <nav aria-label="素材分页" className="mt-8 flex items-center justify-center gap-4">
                  <Button disabled={page <= 1} onClick={() => imageSearchActive ? void loadImagePage(page - 1, marketPurchase) : void loadItems(page - 1)}>上一页</Button>
                  <span aria-live="polite">{page} / {Math.ceil(total / MARKET_PAGE_SIZE)}</span>
                  <Button disabled={page * MARKET_PAGE_SIZE >= total} onClick={() => imageSearchActive ? void loadImagePage(page + 1, marketPurchase) : void loadItems(page + 1)}>下一页</Button>
                </nav>
              )}
              {!loading && publicMarketLocked && total > MARKET_PAGE_SIZE ? (
                <div className="mt-8 flex justify-center">
                  <Button
                    type="button"
                    onClick={() => requireLogin("/market")}
                    className="rounded-full border border-white/14 bg-white px-5 py-2.5 text-sm font-semibold text-black shadow-[0_14px_34px_rgba(255,255,255,0.12)] transition hover:bg-cyan-50"
                  >
                    加载更多素材
                  </Button>
                </div>
              ) : null}
            </div>
          </section>
        </main>
      </div>

      {directListingDraft ? (
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/78 px-4 py-6 backdrop-blur-md"
          onClick={() => {
            if (!isSubmittingDirectListing) closeDirectListingDialog();
          }}
        >
          <div
            className="grid max-h-[92vh] w-full max-w-5xl overflow-hidden rounded-[1.65rem] border border-white/12 bg-[#07080c]/96 shadow-[0_28px_96px_rgba(0,0,0,0.58)] lg:grid-cols-[minmax(0,0.92fr)_minmax(360px,0.9fr)]"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="min-h-[360px] bg-[radial-gradient(circle_at_35%_18%,rgba(52,211,153,0.16),transparent_34%),linear-gradient(180deg,rgba(255,255,255,0.045),rgba(255,255,255,0.015))] p-4 sm:p-5">
              <label
                className="group relative flex h-full min-h-[360px] cursor-pointer flex-col items-center justify-center overflow-hidden rounded-[1.35rem] border border-dashed border-emerald-200/22 bg-black/34 p-5 text-center transition hover:border-emerald-100/48 hover:bg-emerald-300/[0.055]"
                onDragOver={(event) => {
                  event.preventDefault();
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDirectListingImage(event.dataTransfer.files.item(0));
                }}
              >
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="sr-only"
                  disabled={isSubmittingDirectListing}
                  onChange={(event) => {
                    setDirectListingImage(event.currentTarget.files?.item(0) || null);
                    event.currentTarget.value = "";
                  }}
                />
                {directListingDraft.imagePreviewUrl ? (
                  <>
                    <SafeImage
                      src={directListingDraft.imagePreviewUrl}
                      alt="待上架图片预览"
                      fill
                      sizes="(min-width: 1024px) 48vw, 92vw"
                      className="object-contain p-5"
                    />
                    <div className="absolute inset-x-4 bottom-4 rounded-2xl border border-white/10 bg-black/68 px-4 py-3 text-left shadow-[0_18px_42px_rgba(0,0,0,0.34)] backdrop-blur-xl">
                      <p className="text-sm font-semibold text-white">
                        {directListingDraft.imageFile?.name || "已选择图片"}
                      </p>
                      <p className="mt-1 text-xs text-white/52">
                        点击或拖拽可重新选择上架图片
                      </p>
                    </div>
                  </>
                ) : (
                  <div className="relative z-10 flex max-w-sm flex-col items-center">
                    <span className="grid h-16 w-16 place-items-center rounded-full border border-emerald-100/20 bg-emerald-300/[0.12] text-emerald-100 shadow-[0_18px_48px_rgba(16,185,129,0.16)]">
                      <svg
                        className="h-7 w-7"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={1.7}
                          d="M12 16V4m0 0 4.5 4.5M12 4 7.5 8.5M5 20h14"
                        />
                      </svg>
                    </span>
                    <h2 className="mt-5 text-2xl font-semibold text-white">
                      上传图片上架
                    </h2>
                    <p className="mt-3 text-sm leading-6 text-white/54">
                      点击选择或直接拖拽图片到这里，填写标题、标签和售价后提交审核。
                    </p>
                    <p className="mt-3 rounded-full border border-white/10 bg-white/[0.045] px-3 py-1.5 text-xs text-white/42">
                      支持 PNG / JPG / WebP / GIF，最大 10MB
                    </p>
                  </div>
                )}
              </label>
            </div>

            <div className="min-h-0 overflow-y-auto p-5 sm:p-6">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-[0.22em] text-emerald-200/70">
                    Market Listing
                  </p>
                  <h2 className="mt-2 text-2xl font-semibold text-white">
                    自定义上架卖图
                  </h2>
                  <p className="mt-2 text-sm leading-6 text-white/46">
                    上传自己的图案素材，提交后进入待审核，审核通过后用户可用钻石购买。
                  </p>
                </div>
                <CloseButton
                  type="button"
                  onClick={closeDirectListingDialog}
                  disabled={isSubmittingDirectListing}
                  aria-label="关闭上架弹窗"
                />
              </div>

              <div className="mt-6 space-y-4">
                <label className="block">
                  <span className="text-sm font-medium text-white/72">
                    素材标题
                  </span>
                  <input
                    value={directListingDraft.title}
                    maxLength={120}
                    disabled={isSubmittingDirectListing}
                    onChange={(event) =>
                      setDirectListingDraft((current) =>
                        current ? { ...current, title: event.target.value } : current,
                      )
                    }
                    placeholder="例如：复古花卉手机壳图案"
                    className="mt-2 w-full rounded-2xl border border-white/10 bg-white/[0.055] px-4 py-3 text-sm text-white outline-none transition placeholder:text-white/24 focus:border-emerald-200/36 focus:bg-white/[0.075]"
                  />
                </label>

                <label className="block">
                  <span className="text-sm font-medium text-white/72">
                    素材说明
                  </span>
                  <textarea
                    value={directListingDraft.description}
                    rows={4}
                    maxLength={1000}
                    disabled={isSubmittingDirectListing}
                    onChange={(event) =>
                      setDirectListingDraft((current) =>
                        current
                          ? { ...current, description: event.target.value }
                          : current,
                      )
                    }
                    className="mt-2 w-full resize-none rounded-2xl border border-white/10 bg-white/[0.055] px-4 py-3 text-sm leading-6 text-white outline-none transition placeholder:text-white/24 focus:border-emerald-200/36 focus:bg-white/[0.075]"
                  />
                </label>

                <div className="grid gap-4 sm:grid-cols-[1fr_140px]">
                  <label className="block">
                    <span className="text-sm font-medium text-white/72">
                      分类
                    </span>
                    <input
                      value={directListingDraft.category}
                      disabled={isSubmittingDirectListing}
                      onChange={(event) =>
                        setDirectListingDraft((current) =>
                          current
                            ? { ...current, category: event.target.value }
                            : current,
                        )
                      }
                      className="mt-2 w-full rounded-2xl border border-white/10 bg-white/[0.055] px-4 py-3 text-sm text-white outline-none transition focus:border-emerald-200/36 focus:bg-white/[0.075]"
                    />
                  </label>

                  <label className="block">
                    <span className="text-sm font-medium text-white/72">
                      <span className="inline-flex items-center gap-1.5"><DiamondIcon className="size-4" />售价（钻石）</span>
                    </span>
                    <input
                      type="number"
                      min={0.01} step={0.01}
                      max={9999}
                      value={directListingDraft.priceDiamonds}
                      disabled={isSubmittingDirectListing}
                      onChange={(event) =>
                        setDirectListingDraft((current) =>
                          current
                            ? {
                                ...current,
                                priceDiamonds: Number(event.target.value) || 0,
                              }
                            : current,
                        )
                      }
                      className="mt-2 w-full rounded-2xl border border-white/10 bg-white/[0.055] px-4 py-3 text-sm text-white outline-none transition focus:border-emerald-200/36 focus:bg-white/[0.075]"
                    />
                  </label>
                </div>

                <label className="block">
                  <span className="text-sm font-medium text-white/72">
                    标签
                  </span>
                  <input
                    value={directListingDraft.tags}
                    disabled={isSubmittingDirectListing}
                    onChange={(event) =>
                      setDirectListingDraft((current) =>
                        current ? { ...current, tags: event.target.value } : current,
                      )
                    }
                    placeholder="用空格或逗号分隔，例如：手机壳 彩绘 花卉"
                    className="mt-2 w-full rounded-2xl border border-white/10 bg-white/[0.055] px-4 py-3 text-sm text-white outline-none transition placeholder:text-white/24 focus:border-emerald-200/36 focus:bg-white/[0.075]"
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-4 rounded-2xl border border-white/10 bg-white/[0.04] px-4 py-3 transition hover:border-white/18 hover:bg-white/[0.065]">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white/76">
                      PSD 图层文件（可选）
                    </p>
                    <p className="mt-1 truncate text-xs text-white/42">
                      {directListingDraft.psdFile
                        ? directListingDraft.psdFile.name
                        : "可上传 PSD，买家购买后可下载图层文件"}
                    </p>
                  </div>
                  <span className="shrink-0 rounded-full border border-white/12 bg-black/36 px-3 py-1.5 text-xs font-semibold text-white/64">
                    选择 PSD
                  </span>
                  <input
                    type="file"
                    accept=".psd,application/octet-stream"
                    className="sr-only"
                    disabled={isSubmittingDirectListing}
                    onChange={(event) => {
                      setDirectListingPsd(event.currentTarget.files?.item(0) || null);
                      event.currentTarget.value = "";
                    }}
                  />
                </label>
              </div>

              <div className="mt-7 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                <Button
                  type="button"
                  onClick={closeDirectListingDialog}
                  disabled={isSubmittingDirectListing}
                  className="rounded-full border border-white/10 bg-white/[0.045] px-5 py-3 text-sm font-semibold text-white/62 transition hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  取消
                </Button>
                <Button
                  type="button"
                  onClick={submitDirectListing}
                  disabled={
                    isSubmittingDirectListing || !directListingDraft.imageFile
                  }
                  className="rounded-full border border-emerald-100/28 bg-emerald-300 px-6 py-3 text-sm font-semibold text-black shadow-[0_16px_42px_rgba(52,211,153,0.2)] transition hover:bg-emerald-200 disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-white/[0.08] disabled:text-white/34 disabled:shadow-none"
                >
                  {isSubmittingDirectListing ? "提交中..." : "提交审核"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {removalItem ? (
        <MarketDialog titleId="market-removal-confirm-title" confirm className="w-[min(380px,calc(100%-24px))] p-4"
          onDismiss={() => { if (busyItemId !== removalItem.id) setRemovalItem(null); }}>
            <div className="flex items-start gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-red-200/18 bg-red-400/[0.09] text-red-100">
                <svg
                  className="h-5 w-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.8}
                    d="M12 9v4m0 4h.01M10.3 4.8 3.2 17.1A2 2 0 0 0 4.9 20h14.2a2 2 0 0 0 1.7-2.9L13.7 4.8a2 2 0 0 0-3.4 0Z"
                  />
                </svg>
              </span>
              <div className="min-w-0">
                <h2
                  id="market-removal-confirm-title"
                  className="text-base font-semibold text-white"
                >
                  确认{removalAction}素材
                </h2>
                <p className="mt-1 line-clamp-2 text-sm text-white/56">
                  {removalItem.title}
                </p>
              </div>
            </div>

            <p className="mt-4 rounded-2xl border border-white/10 bg-white/[0.035] px-3 py-2.5 text-xs leading-5 text-white/48">
              {removalItem.status === "delisted"
                ? "删除后，这条记录会从「我的上架」移除。已购用户仍可查看和下载素材。"
                : "确认下架这个素材吗？下架后不会在图市公开展示，已购用户仍可在购买记录中查看和下载。"}
            </p>

            <div className="mt-5 flex gap-2">
              <Button
                type="button"
                onClick={() => setRemovalItem(null)}
                disabled={busyItemId === removalItem.id}
                className="flex-1 rounded-full border border-white/10 bg-white/[0.055] px-4 py-2.5 text-sm font-semibold text-white/64 transition hover:bg-white/[0.09] hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                取消
              </Button>
              <Button
                type="button"
                onClick={() => void confirmListingRemoval(removalItem)}
                disabled={busyItemId === removalItem.id}
                className="flex-1 rounded-full border border-red-200/20 bg-red-400/[0.16] px-4 py-2.5 text-sm font-semibold text-red-50 transition hover:border-red-100/34 hover:bg-red-400/[0.22] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busyItemId === removalItem.id
                  ? `${removalAction}中…`
                  : `确认${removalAction}`}
              </Button>
            </div>
        </MarketDialog>
      ) : null}

      {selectedItem && <MarketDialog titleId="market-preview-title" className={styles.preview} onDismiss={() => setSelectedItem(null)}>
        <header className={`${form.header} ${styles.previewHeader}`}>
          <span className={form.icon}><MarketIcon /></span>
          <div className="min-w-0 flex-1">
            <h2 id="market-preview-title">{selectedItem.title}</h2>
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1"><span>{selectedItem.category}</span><AccountIdentity account={selectedItem.sellerAccount ?? {name:selectedItem.sellerName || "创作者"}} size={22}/><time>{formatDate(selectedItem.createdAt)}</time></p>
          </div>
          <CloseButton type="button" onClick={() => setSelectedItem(null)} aria-label="关闭详情" />
        </header>
        <div className={form.body}>
          <div className={styles.detailsBody}>
            <figure className={styles.artwork}>
              <div className={`${styles.canvas} ${selectedLayer ? styles.checker : ""}`}>
                {previewUrl
                  ? <SafeImage src={previewUrl} alt={previewTitle} fill sizes="(max-width: 730px) 94vw, 640px" className="object-contain" />
                  : <p className="text-sm text-slate-400">{selectedLayer ? "该图层暂无预览" : "暂无预览图"}</p>}
              </div>
              <figcaption>
                <span>{previewTitle}</span>
                {selectedLayer && <span className="shrink-0">{selectedLayer.width} × {selectedLayer.height}</span>}
              </figcaption>
            </figure>
            <aside className={styles.inspector}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3>素材信息</h3>
                {(selectedItem.status !== "approved" || activeTab === "mine") &&
                  <span className={`rounded-md border px-2 py-0.5 text-[11px] ${getMarketItemStatusBadgeClass(selectedItem.status)}`}>{MARKET_ITEM_STATUS_LABEL[selectedItem.status]}</span>}
              </div>
              <MarketFileInfo key={selectedItem.id} id={selectedItem.id} />
              {selectedItem.description && <p className={`${styles.description} mt-2 whitespace-pre-wrap`}>{selectedItem.description}</p>}
              {!!selectedItem.tags?.length && <div className={styles.tags}>
                {selectedItem.tags.map((tag, index) => <span key={`${tag}-${index}`}>{tag}</span>)}
              </div>}
              {selectedItem.rejectionReason && selectedItem.status === "rejected" && <p className="mt-2 text-xs text-rose-200">驳回原因：{selectedItem.rejectionReason}</p>}
              <div className={styles.layerTitle}>
                <h3>{selectedItem.hasPsd ? "PSD 图层" : "文件内容"}</h3>
                {selectedItem.hasPsd && layerCount > 0 && <small>{layerCount} 层</small>}
              </div>
              {selectedItem.hasPsd ? <>
                <div className={styles.layers} role="group" aria-label="选择预览图层">
                  <Button type="button" className={styles.layer} aria-pressed={selectedLayerPreviewId === "source"} onClick={() => setSelectedLayerPreviewId("source")}>
                    <span className={styles.thumb}>{wholeThumbnail && <SafeImage src={wholeThumbnail} alt="" fill sizes="37px" className="object-contain" />}</span>
                    <strong>整图预览</strong>
                  </Button>
                  {selectedItem.psdLayers?.map(layer => <Button type="button" key={layer.id} className={styles.layer}
                    disabled={!layer.previewUrl} aria-pressed={selectedLayerPreviewId === layer.id} onClick={() => setSelectedLayerPreviewId(layer.id)}>
                    <span className={`${styles.thumb} ${styles.checker}`}>{layer.previewUrl && <SafeImage src={layer.previewUrl} alt="" fill sizes="37px" className="object-contain" />}</span>
                    <span className="min-w-0"><strong>{layer.name}</strong>
                      <small>{layer.width} × {layer.height}{layer.visible ? "" : " · 隐藏层"}{layer.previewUrl ? "" : layer.width && layer.height ? " · 无预览" : " · 无独立像素"}</small>
                    </span>
                  </Button>)}
                </div>
                {layerCount > marketLayerPreviewLimit && <p className={styles.terms}>显示前 {marketLayerPreviewLimit} 层</p>}
                {!hasCompleteLayerList(selectedItem) && (psdPreviewingItemId === selectedItem.id
                  ? <p className={styles.terms} role="status">正在解析 PSD 图层…</p>
                  : <div className="mt-2">
                    {psdPreviewErrorByItemId[selectedItem.id] && <p className="mb-2 text-xs text-amber-200">{psdPreviewErrorByItemId[selectedItem.id]}</p>}
                    <Button variant="secondary" type="button" className={styles.button} onClick={() => void requestPsdPreview(selectedItem, true)}>重新解析图层</Button>
                  </div>)}
              </> : <p className={styles.description}>原图</p>}
            </aside>
          </div>
        </div>
        <footer className={`${form.footer} ${styles.footer}`}>
          <small className={styles.license}>非独家授权，禁止转售素材文件。</small>
          {!canPurchaseSelected &&
            <span className={styles.price}>标价 <MarketPrice cents={listPrice(selectedItem)} /></span>}
          {purchaseCompletedItemId === selectedItem.id && <Button variant="secondary" type="button" className={styles.button}
            onClick={() => { setSelectedItem(null); setActiveTab("purchased"); }}>查看已购</Button>}
          {selectedItem.status === "pending" && user?.isAdmin ? <>
            <Button variant="secondary" type="button" className={styles.button} disabled={busyItemId === selectedItem.id} onClick={() => void reviewItem(selectedItem, "rejected")}>驳回</Button>
            <Button variant="primary" type="button" className={styles.upload} disabled={busyItemId === selectedItem.id} onClick={() => void reviewItem(selectedItem, "approved")}>通过审核</Button>
          </> : canDownloadSelected ? <>
            {selectedItem.hasPsd && <Button variant="secondary" type="button" className={styles.button} disabled={busyItemId === selectedItem.id + "-psd"} onClick={() => void downloadItem(selectedItem, "psd")}>下载 PSD</Button>}
            <Button variant="primary" type="button" className={styles.upload} disabled={busyItemId === selectedItem.id + "-image"} onClick={() => void downloadItem(selectedItem, "image")}>下载原图</Button>
          </> : canPurchaseSelected ? <DiamondPaymentButton payable={payable} listPrice={listPrice(selectedItem)}
            label={`购买素材，支付 ${formatDiamonds(payable)} 钻石`}
            pendingLabel={busyItemId === selectedItem.id ? "购买中…" : undefined}
            onClick={() => void purchaseItem(selectedItem)} /> : <p className="text-xs text-slate-400">当前状态暂不可购买</p>}
          {canRemoveSelected && <Button variant="secondary" type="button" className={styles.button} disabled={busyItemId === selectedItem.id}
            onClick={() => setRemovalItem(selectedItem)}>{selectedItem.status === "delisted" ? "删除素材" : "下架素材"}</Button>}
        </footer>
      </MarketDialog>}

    </div>
  );
}

export default function MarketPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-black text-white">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-purple-400/30 border-t-purple-300" />
        </div>
      }
    >
      <MarketPageContent />
    </Suspense>
  );
}
