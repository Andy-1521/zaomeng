import Image from 'next/image';
import { notFound } from 'next/navigation';
import { PageLink } from '@/components/PageNavigation';
import { publicMetadata, services } from '@/lib/publicPages';
import patterns from '../../market/market-hero-small.webp';

const guides = {
  extraction: {
    intro: '从手机壳实拍图中提取背面彩绘，适合手里只有商品照片、需要整理平面图案的商家和设计师。',
    action: '进入图库提取彩绘', href: '/home',
    sections: [
      ['哪张照片适合提取？', '优先选镜头正对壳背、四边完整的照片。多款手机壳放在一起时，先裁出目标款，保留边缘的文字和细线。'],
      ['透明壳怎么拍？', '在壳内垫一张与印花颜色有反差的纯色纸。白色印花用深色纸，深色印花用浅色纸，避开灯光反射和手指遮挡。'],
      ['提取后怎么核对？', '在图库选中图片，使用彩绘提取。将结果与实拍并排放大，检查小字、图案间距和透明区域。镜头孔遮住的部分只能推测补全，重要细节建议补充其他角度的参考图。'],
    ],
  },
  tracing: {
    intro: '手机壳图案有细小文字、复杂线条或需要单独调整的元素时，可以在造梦AI发布人工临摹需求，说明要保留和补画的部分。',
    action: '进入临摹图需', href: '/dispatch',
    sections: [
      ['先选一张主参考图', '选一张能看清整体构图的壳背照片作为主图。其他照片用来补充局部细节。如果几张图的颜色不同，注明以哪张为准。'],
      ['临摹需求怎么写？', '例如，保留原图文字和花纹间距，去掉壳边和反光，镜头位置按第二张图补全。底纹、文字和主体分别放在独立图层，方便后续换色。'],
      ['收到文件后怎么验收？', '按相同方向对齐原图和交付图，先看主体比例与位置，再放大核对笔画、颜色和边缘。需要修改时，标明具体区域和期望效果。'],
    ],
  },
  psd: {
    intro: '在造梦AI图市用手机壳商品图搜索相似图案，查看带 PSD 标记的素材，为换底色、移动主体或适配不同机型选择分层文件。',
    action: '去图市以图搜图', href: '/market',
    sections: [
      ['怎么找到相似图案？', '在图市选择图片搜索。商品图带包装或大段宣传文字时，先裁到壳背范围。对比搜索结果中的主体轮廓、文字方向和底纹排列。'],
      ['图层越多越好吗？', '关键是要修改的元素能否独立编辑。换底色时看主体和背景是否分开，移动文字时看字与装饰是否合并。购买前先查看素材详情和图层预览。'],
      ['换机型时要检查什么？', '按目标机型模板核对镜头开孔和边缘裁切线。移动主体后检查背景是否留白，再按印刷方要求确认尺寸、分辨率和颜色模式。'],
    ],
  },
};

type Props = { params: Promise<{ slug: string }> };
export const dynamicParams = false;
export const generateStaticParams = () => services.map(({ slug }) => ({ slug }));

function getService(slug: string) {
  const service = services.find(item => item.slug === slug);
  if (!service) notFound();
  return { ...service, ...guides[service.slug] };
}

export async function generateMetadata({ params }: Props) {
  const { slug, name, intro } = getService((await params).slug);
  return publicMetadata(`/services/${slug}`, `${name} - 造梦AI`, intro);
}

export default async function ServicePage({ params }: Props) {
  const guide = getService((await params).slug);
  return (
    <main className="min-h-screen bg-[#0b0c10] px-5 pb-12 text-white">
      <article className="mx-auto max-w-3xl">
        <header className="flex items-center justify-between py-5">
          <PageLink className="flex items-center gap-2 text-lg font-semibold" href="/market" aria-label="造梦AI，返回首页" prefetch={false}>
            <Image src="/assets/32.png" width={26} height={26} alt="" />造梦AI
          </PageLink>
          <PageLink className="text-sm text-cyan-200" href="/market" prefetch={false}>浏览图市</PageLink>
        </header>
        <Image src={patterns} unoptimized alt="图市手机壳图案选集" className="h-32 w-full rounded-lg object-cover sm:h-48" />
        <h1 className="mt-8 text-2xl font-semibold sm:text-4xl">{guide.name}</h1>
        <p className="mt-4 leading-7 text-white/75">{guide.intro}</p>
        <PageLink className="my-6 inline-block rounded-md bg-cyan-200 px-5 py-3 text-sm font-semibold text-black hover:bg-cyan-100" href={guide.href} prefetch={false}>{guide.action}</PageLink>
        {guide.sections.map(([title, body]) => (
          <section key={title} className="border-t border-white/15 py-5">
            <h2 className="text-lg font-semibold">{title}</h2>
            <p className="mt-2 leading-7 text-white/70">{body}</p>
          </section>
        ))}
        <nav aria-label="其他服务" className="flex flex-wrap gap-5 border-t border-white/15 pt-6 text-sm text-cyan-200">
          {services.filter(item => item.slug !== guide.slug).map(item => (
            <PageLink key={item.slug} href={`/services/${item.slug}`} prefetch={false}>{item.name}</PageLink>
          ))}
        </nav>
      </article>
    </main>
  );
}
