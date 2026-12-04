'use client';

import Button from "@/components/ui/Button";
import { useCallback, useEffect, useMemo, useState } from 'react';
import ContactAdminCard from '@/components/ContactAdminCard';
import { showToast } from '@/lib/toast';

type StoreInstallOption = {
  label: string;
  browser: string;
  href: string;
};

type PluginInstallPanelProps = {
  version: string;
  storeInstallOptions?: StoreInstallOption[];
};

type PluginConnectionState = {
  ready: boolean;
  version: string | null;
  checkedAt: number | null;
};

const extensionUrls = [
  {
    label: 'Chrome 扩展管理页',
    value: 'chrome://extensions/',
    description: 'Chrome / Brave / Arc 通常使用这个地址',
  },
  {
    label: 'Edge 扩展管理页',
    value: 'edge://extensions/',
    description: 'Microsoft Edge 使用这个地址',
  },
];

const installSteps = [
  {
    title: '解压插件包',
    description: '下载完成后先解压 zip，保留解压出来的 zaomeng-capture 文件夹。',
  },
  {
    title: '打开扩展管理页',
    description: '复制下方 Chrome 或 Edge 地址到浏览器地址栏，进入扩展管理页面。',
  },
  {
    title: '开启开发者模式',
    description: '打开右上角开发者模式，然后选择“加载已解压的扩展程序”。',
  },
  {
    title: '选择插件文件夹',
    description: '选择刚才解压出的 zaomeng-capture 文件夹，不要选择 zip 文件本身。',
  },
  {
    title: '刷新造梦AI检查连接',
    description: '安装完成后回到造梦AI刷新页面，顶部会显示插件连接状态。',
  },
];

export default function PluginInstallPanel({ version, storeInstallOptions = [] }: PluginInstallPanelProps) {
  const [guideOpen, setGuideOpen] = useState(false);
  const [downloadStarted, setDownloadStarted] = useState(false);
  const [connection, setConnection] = useState<PluginConnectionState>({
    ready: false,
    version: null,
    checkedAt: null,
  });

  const availableStoreInstallOptions = useMemo(
    () => storeInstallOptions.filter((item) => Boolean(item.href)),
    [storeInstallOptions],
  );

  const pingExtension = useCallback(() => {
    if (typeof window === 'undefined') return;
    setConnection((current) => ({ ...current, checkedAt: Date.now() }));
    window.postMessage(
      { source: 'zaomeng-web', type: 'ZAOMENG_EXTENSION_PING' },
      window.location.origin,
    );
  }, []);

  useEffect(() => {
    const handler = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as {
        source?: string;
        type?: string;
        payload?: { version?: string } | null;
      };

      if (
        data?.source === 'zaomeng-extension' &&
        data.type === 'ZAOMENG_EXTENSION_READY'
      ) {
        setConnection({
          ready: true,
          version: data.payload?.version || null,
          checkedAt: Date.now(),
        });
      }
    };

    window.addEventListener('message', handler);
    const timer = window.setTimeout(pingExtension, 600);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('message', handler);
    };
  }, [pingExtension]);

  const startDownload = () => {
    setGuideOpen(true);
    setDownloadStarted(true);
    showToast('插件包已开始下载，请下载后按步骤安装', 'info');
    window.location.href = '/api/plugin/download?browser=chromium';
  };

  const copyText = async (text: string, message: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(message, 'success');
    } catch {
      showToast('复制失败，请手动复制', 'error');
    }
  };

  return (
    <div className="mt-8 max-w-2xl">
      <p className="mb-3 text-xs font-medium tracking-[0.2em] text-emerald-100/70">
        从这里开始
      </p>

      {availableStoreInstallOptions.length > 0 ? (
        <div className="mb-4 rounded-2xl border border-emerald-300/16 bg-emerald-400/[0.06] p-3">
          <p className="text-sm font-semibold text-emerald-50">浏览器商店安装</p>
          <p className="mt-1 text-xs leading-5 text-emerald-50/58">
            上架后优先用商店安装，浏览器会自动完成安装和更新。
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {availableStoreInstallOptions.map((item) => (
              <a
                key={item.browser}
                href={item.href}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-10 items-center justify-center rounded-xl border border-emerald-300/22 bg-emerald-400/[0.09] px-3 text-sm font-medium text-emerald-50 transition hover:bg-emerald-400/[0.14]"
              >
                {item.browser} 商店安装
              </a>
            ))}
          </div>
        </div>
      ) : null}

      <Button
        type="button"
        onClick={startDownload}
        className="group flex w-full min-h-[5.3rem] items-center gap-4 rounded-3xl border border-cyan-300/18 bg-white/[0.045] px-5 py-4 text-left text-white shadow-[0_18px_55px_rgba(0,0,0,0.22)] transition hover:-translate-y-0.5 hover:bg-white/[0.07] sm:px-6"
      >
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/[0.08] text-xs font-semibold text-white ring-1 ring-white/10">
          1
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-base font-semibold sm:text-lg">
            安装插件：下载并展开指引
          </span>
          <span className="mt-1 block text-xs leading-5 text-white/50 sm:text-sm">
            点击后自动下载 zip，并显示 Chrome / Edge 手动安装步骤和连接检测。
          </span>
        </span>
        <span className="hidden shrink-0 rounded-full border border-white/12 bg-white/[0.06] px-4 py-2 text-sm font-semibold text-white transition group-hover:bg-white/[0.1] sm:inline-flex">
          点击下载
        </span>
      </Button>

      <Button
        type="button"
        onClick={startDownload}
        className="mt-3 inline-flex w-full min-h-11 items-center justify-center rounded-2xl bg-white text-sm font-semibold text-black shadow-[0_14px_36px_rgba(255,255,255,0.12)] transition hover:bg-cyan-50 sm:hidden"
      >
        下载插件包
      </Button>

      <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-white/45">
        <span>
          浏览器限制：未上架商店前，网页不能静默一键安装扩展，需要下载后手动加载。
        </span>
        <Button
          type="button"
          onClick={() => setGuideOpen((current) => !current)}
          className="rounded-full border border-white/10 bg-white/[0.045] px-3 py-1.5 text-white/66 transition hover:bg-white/[0.1] hover:text-white"
        >
          {guideOpen ? '收起安装步骤' : '展开安装步骤'}
        </Button>
      </div>

      <div className="mt-4 rounded-2xl border border-white/10 bg-black/24 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-white">当前连接状态</p>
            <p className="mt-1 text-xs text-white/42">
              {connection.ready
                ? `插件已连接${connection.version ? ` · v${connection.version}` : ''}`
                : connection.checkedAt
                  ? '暂未检测到插件，安装后请刷新或重新检测'
                  : '正在检测插件连接'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`h-2.5 w-2.5 rounded-full ${connection.ready ? 'bg-emerald-300 shadow-[0_0_14px_rgba(110,231,183,0.75)]' : 'bg-white/32'}`}
            />
            <Button
              type="button"
              onClick={pingExtension}
              className="rounded-full border border-white/12 bg-white/[0.055] px-3 py-1.5 text-xs font-semibold text-white/64 transition hover:bg-white/[0.1] hover:text-white"
            >
              重新检测
            </Button>
          </div>
        </div>
      </div>

      {guideOpen ? (
        <div className="mt-4 space-y-4 rounded-3xl border border-cyan-300/16 bg-cyan-400/[0.055] p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-cyan-50">
                手动安装步骤 · 最新版 v{version}
              </p>
              <p className="mt-1 text-xs leading-5 text-cyan-50/52">
                {downloadStarted
                  ? '插件包已开始下载，按下面步骤完成安装即可。'
                  : '如果已经下载过插件包，也可以直接按下面步骤安装。'}
              </p>
            </div>
            <Button
              type="button"
              onClick={startDownload}
              className="rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-black transition hover:bg-cyan-50"
            >
              重新下载
            </Button>
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            {extensionUrls.map((item) => (
              <Button
                key={item.value}
                type="button"
                onClick={() => copyText(item.value, `${item.label}已复制`)}
                className="rounded-2xl border border-white/10 bg-black/20 px-3 py-3 text-left transition hover:bg-white/[0.07]"
              >
                <span className="block text-sm font-medium text-white/88">{item.label}</span>
                <span className="mt-1 block font-mono text-xs text-cyan-100/76">{item.value}</span>
                <span className="mt-1 block text-xs leading-5 text-white/38">{item.description}</span>
              </Button>
            ))}
          </div>

          <ol className="space-y-3">
            {installSteps.map((step, index) => (
              <li key={step.title} className="grid grid-cols-[1.8rem_1fr] gap-3">
                <span className="flex h-7 w-7 items-center justify-center rounded-xl bg-white text-xs font-semibold text-black">
                  {index + 1}
                </span>
                <span>
                  <span className="block text-sm font-medium text-white/90">{step.title}</span>
                  <span className="mt-1 block text-xs leading-5 text-white/48">{step.description}</span>
                </span>
              </li>
            ))}
          </ol>

          <ContactAdminCard compact />
        </div>
      ) : null}
    </div>
  );
}
