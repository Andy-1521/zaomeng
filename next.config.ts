import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 本地验收经常使用 127.0.0.1:5001；Next.js 16 默认会拦截非 localhost 的开发资源请求，
  // 导致客户端水合/HMR 失败，按钮点击无响应。仅影响本地 dev server。
  serverExternalPackages: ['onnxruntime-node', '@techstark/opencv-js'],
  outputFileTracingIncludes: { '/api/market/image-search': ['./models/market/*.onnx', './src/lib/marketPrintDetector.mjs'] },
  allowedDevOrigins: ["127.0.0.1", "localhost"],

  // 设置 API 路由的 body 大小限制
  async headers() {
    return [
      {
        source: '/api/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: "default-src 'self'; script-src 'self' 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:;",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
