// Exercise file actions through real local pages. Network fixtures supply versioned files and permissions.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import sharp from "sharp";

const origin = new URL(process.env.PREVIEW_ORIGIN || "http://127.0.0.1:5001");
assert.ok(["localhost", "127.0.0.1"].includes(origin.hostname));
const output = process.env.SCREENSHOT_DIR || ".cache/file-actions-ui";
await mkdir(output, { recursive: true });
const photo = "/assets/phone-case-demo.jpg";
const jpg = await readFile("public" + photo);
const {width:photoWidth,height:photoHeight} = await sharp(jpg).metadata();
const previewSize = {width:photoWidth,height:photoHeight};
// Separate download byte fixture: a 1×1 RGB PSD with three uncompressed channels.
const psd = Buffer.from("38425053000100000000000000030000000100000001000800030000000000000000000000000000ff0080", "hex");
// Chromium can bypass request interception for same-origin links with a download attribute.
const firstPsd = Buffer.from(psd);
firstPsd[firstPsd.length-1] = 0;
const draftUrl = bytes => "data:application/octet-stream;base64," + bytes.toString("base64");
const fileBase = "/api/fixture-files";
const psdUrl = fileBase+"/design.psd";
const at = "2026-12-07T04:30:00Z";
const admin = { id: "staff", username: "测试管理员", isAdmin: true };
const buyer = { id: "buyer", username: "晓荷" };
const base = "/api/dispatch/orders/file-order";
const versions = [0, 1].map(version => ({ version, hasSourceFile:true, comparisonImageUrl:base + "/delivery-image?version="+version, deliveredAt:at }));
const order = { id:"file-order", title:"透明壳彩绘", material:"透明壳", userId:buyer.id, buyerName:buyer.username, designerUserId:"artist", designerName:"山雀",
  status:"completed", orderNumber:"DP-1207", sourceImageUrl:photo, sourceImageUrls:[photo], hasSourceFile:true, deliveryHours:24,
  createdAt:at, deliveredAt:at, confirmedAt:at, revisionCount:1, deliveryVersions:versions, comparisonImageUrl:versions[1].comparisonImageUrl,
  deliveryAccess:"original", reviewJobId:"file-review" };
const firstDraft = { version:1, round:0, label:"初稿", source:"artist", status:"returned", createdAt:at,
  psdUrl:draftUrl(firstPsd), effectUrl:photo+"?version=1", effectDownload:{url:photo,name:"效果图.jpg"}, comparisonUrl:photo,
  checks:{layers:["彩绘 V1"],...previewSize} };
const draft = { ...firstDraft, version:2, round:1, label:"第 1 次修改", status:"review", createdAt:"2026-12-07T04:50:00Z",
  psdUrl:draftUrl(psd), effectUrl:photo+"?version=2", checks:{layers:["彩绘 V2"],...previewSize} };
const review = { ...order, ...draft, orderId:order.id, orderStatus:"in_progress", jobId:"file-review", artist:{name:"山雀"}, currentDraftVersion:draft.version,
  drafts:[firstDraft,draft], reviewHistory:[],
  reviewOwnership:{reviewer:null,canWrite:true,canClaim:false,canReassign:true}, sourceDownloads:[{url:photo,name:"原照.jpg"}] };
const market = { id:"file-market", title:"彩绘素材", category:"彩绘", sellerId:"artist", sellerName:"山雀", priceCents:100, purchased:true,
  hasPsd:true, psdLayerCount:1, status:"approved",
  thumbnailUrl:photo, previewImageUrl:"/api/market/preview?itemId=file-market", createdAt:at };
const browser = await chromium.launch();
const samples = [];
const signatures = new Map();
try {
  for (const width of [1365,390]) {
    const context = await browser.newContext({ viewport:{width,height:width===390?844:900}, hasTouch:width===390, serviceWorkers:"block" });
    const page = await context.newPage();
    const errors = [];
    const served = [];
    let actor = admin, currentOrder = order, purchased = true;
    await context.addInitScript(() => localStorage.setItem("user", sessionStorage.getItem("test-user") || JSON.stringify({id:"staff",username:"测试管理员",isAdmin:true})));
    page.on("pageerror", e => errors.push(e.message));
    const attachment = (route, isPsd, body = isPsd ? psd : jpg) => route.fulfill({body,contentType:"application/octet-stream",
      headers:{"content-disposition":'attachment; filename="'+(isPsd?"design.psd":"effect.jpg")+'"'}});
    await context.route("**/api/**", route => {
      const {pathname:path, searchParams:q} = new URL(route.request().url());
      const send = data => route.fulfill({json:{success:true,data}});
      if (path===psdUrl || path===fileBase+"/effect.jpg") {
        served.push(path);
        return attachment(route,path===psdUrl);
      }
      if (path.endsWith("/psd-preview")) {
        const name = path==="/api/dispatch/reviews/psd-preview" ? "彩绘 V"+q.get("version") : "彩绘";
        return q.has("layer") ? route.fulfill({body:jpg,contentType:"image/jpeg"}) :
          route.fulfill({json:{...previewSize,layers:[{id:1,name,parentId:null,left:0,top:0,...previewSize,canPreview:true,visible:true}]}});
      }
      if (path===base+"/revision") return send({canHandle:true,canSend:true,messages:[],timeline:[{kind:"delivery",version:1,at,image:versions[1].comparisonImageUrl,designer:"山雀"}]});
      if (path===base+"/delivery-image") return q.has("download") ? attachment(route,false) : route.fulfill({body:jpg,contentType:"image/jpeg"});
      if (path===base+"/source") return attachment(route,true,q.get("version")==="0" ? firstPsd : psd);
      if (path==="/api/dispatch/orders" || path==="/api/admin/dispatch-orders") return route.fulfill({json:{success:true,data:[currentOrder],hasMore:false,counts:{all:1,completed:1}}});
      if (path==="/api/admin/dispatch-reviews") return route.fulfill({json:{items:[review]}});
      if (path==="/api/market/listings") return route.fulfill({json:{success:true,data:[{...market,purchased}],page:1,total:1,pageSize:36}});
      if (path==="/api/market/preview") return route.fulfill({body:jpg,contentType:"image/jpeg"});
      if (path==="/api/market/download") return send({url:q.get("type")==="psd"?psdUrl:fileBase+"/effect.jpg"});
      if (path==="/api/notifications") return send({userId:actor.id,items:[]});
      return send(["/api/auth/refresh","/api/user/profile"].includes(path)?actor:[]);
    });
    async function go(path) { await page.goto(new URL(path, origin).href); }
    async function check(control, label, iconLabel) {
      await control.scrollIntoViewIfNeeded();
      await page.mouse.move(0,0);
      const signature = await control.evaluate(el => {
        const s = getComputedStyle(el), svg = el.querySelector("svg"), b = el.getBoundingClientRect();
        const props = ["height","width","fontFamily","fontSize","fontWeight","lineHeight","letterSpacing","gap","padding","border","borderRadius","backgroundColor","color","textDecorationLine"];
        const style = Object.fromEntries(props.map(p=>[p,s[p]]));
        return {action:el.dataset.fileAction,text:el.innerText,expanded:el.getAttribute("aria-expanded"),style,icon:svg.outerHTML,clipped:el.scrollWidth>el.clientWidth+1 || b.left<0 || b.right>innerWidth+1};
      });
      const key = signature.action+":"+String(signature.expanded)+(iconLabel ? ":icon" : "");
      assert.equal(signature.clipped,false,label);
      assert.equal(signature.style.backgroundColor, "rgba(0, 0, 0, 0)", label);
      assert.equal(signature.style.borderRadius, iconLabel ? "8px" : "0px", label);
      assert.match(signature.style.border, /^0px none/, label);
      assert.equal(signature.style.color, iconLabel && signature.action!=="psd" ? "rgb(174, 173, 186)" : "rgb(200, 187, 223)", label);
      assert.equal(signature.style.fontSize, "13px", label);
      assert.equal(signature.style.height, "32px", label);
      assert.equal(await control.evaluate(el => el.lastElementChild?.tagName.toLowerCase()), "svg", label);
      if (iconLabel) {
        assert.equal(signature.text,"",label);
        assert.equal(signature.style.width,"32px",label);
        await expect(control).toHaveAccessibleName(iconLabel);
        await expect(control).toHaveAttribute("title",iconLabel);
      }
      if (signature.action === "layers") {
        assert.equal(signature.text, "PSD 图层", label);
        assert.equal(await control.locator("svg").evaluate(el => getComputedStyle(el).transform),
          signature.expanded === "true" ? "matrix(-1, 0, 0, -1, 0, 0)" : "none", label);
      }
      if (signatures.has(key)) assert.deepEqual(signature,signatures.get(key),label+" "+width);
      else signatures.set(key,signature);
      samples.push({width,label,...signature});
    }
    const control = (root, action) => root.locator('[data-file-action="'+action+'"]').first();
    async function capture(label, control) {
      await control.scrollIntoViewIfNeeded();
      await page.screenshot({path:output+"/"+width+"-"+label+".png"});
    }
    async function checkLayerImage(root,version) {
      const image = root.getByRole("img",{name:version ? `彩绘 V${version}预览图` : "彩绘预览图",exact:true});
      if (version) await expect(image).toHaveAttribute("src",`/api/dispatch/reviews/psd-preview?jobId=${review.jobId}&version=${version}&layer=1`);
      await expect(image).toHaveJSProperty("naturalWidth",photoWidth);
      await expect(image).toBeVisible();
      const bounds = await image.boundingBox();
      assert.ok(bounds.width>80 && bounds.height>80,"单层预览应以可辨认的尺寸显示");
    }
    async function inspectInlineLayers(root,label,deliveryVersion) {
      const button = control(root,"layers");
      await expect(button).toHaveAttribute("aria-expanded","false");
      await expect(button).not.toHaveAttribute("aria-haspopup");
      await expect(button.locator("svg.lucide-chevron-down")).toHaveCount(1);
      await check(button,label);
      await capture(label+"-收起",button);
      assert.equal(await button.evaluate(el => document.getElementById(el.getAttribute("aria-controls"))?.hidden),true);
      await button.click();
      await expect(button).toHaveAccessibleName("PSD 图层");
      await expect(button).toHaveAttribute("aria-expanded","true");
      const panel = page.locator(`[id="${await button.getAttribute("aria-controls")}"]`);
      const layers = panel.getByRole("group",{name:"选择 PSD 图层"});
      await layers.getByRole("button",{name:/彩绘/}).click();
      await expect(panel.locator("figcaption")).toContainText("X 0 · Y 0");
      await checkLayerImage(panel);
      if (deliveryVersion != null) await expect(panel.getByRole("img",{name:"彩绘预览图",exact:true}))
        .toHaveAttribute("src",`${base}/psd-preview?version=${deliveryVersion}&layer=1`);
      await expect(page.getByRole("dialog",{name:"PSD 图层",exact:true})).toHaveCount(0);
      await check(button,label+"展开");
      await capture(label,button);
      await button.click();
      await expect(button).toHaveAttribute("aria-expanded","false");
      await expect(panel).toBeHidden();
      await expect(button).toHaveAccessibleName("PSD 图层");
    }
    async function inspectReviewLayers(root,label,version) {
      const button = control(root,"layers");
      await expect(button).toHaveAccessibleName("PSD 图层");
      await expect(button).not.toHaveAttribute("aria-controls");
      await expect(button).not.toHaveAttribute("aria-expanded");
      await expect(button).toHaveAttribute("aria-haspopup","dialog");
      await expect(button.locator("svg.lucide-layers")).toHaveCount(1);
      await expect(button.locator("svg.lucide-chevron-down")).toHaveCount(0);
      await check(button,label);
      await button.click();
      const dialog = page.getByRole("dialog",{name:"PSD 图层",exact:true});
      await expect(dialog.getByRole("button",{name:`V${version} 图层`,exact:true})).toHaveAttribute("aria-pressed","true");
      const tree = dialog.getByRole("group",{name:"选择 PSD 图层"});
      const layer = tree.getByRole("button",{name:new RegExp(`^彩绘 V${version} `)});
      await layer.click();
      await expect(layer).toHaveAttribute("aria-pressed","true");
      await expect(dialog.getByText(/单层 · X 0 · Y 0/)).toBeVisible();
      await checkLayerImage(dialog,version);
      await capture(label,layer);
      await dialog.getByRole("button",{name:"恢复文件原始显隐"}).click();
      await expect(layer).toHaveAttribute("aria-pressed","false");
      await dialog.getByRole("button",{name:"关闭图层"}).click();
      await expect(dialog).toHaveCount(0);
      await expect(button).toBeVisible();
    }
    async function download(button, bytes) {
      const [file] = await Promise.all([page.waitForEvent("download"),button.click()]);
      assert.deepEqual(await readFile(await file.path()),bytes);
    }
    async function openImage(root) {
      await control(root,"view").click();
      const close = page.getByRole("dialog").last().getByRole("button",{name:/关闭.*预览/}).last();
      await expect(close).toBeVisible(); await close.click();
    }
    await go("/admin/generations?tab=dispatch");
    await page.getByRole("button",{name:"查看订单档案"}).first().click();
    const record = page.getByRole("dialog",{name:"订单档案",exact:true});
    await record.getByRole("button",{name:"交付文件",exact:true}).click();
    const version = record.getByRole("region",{name:"交付版本记录"}).getByRole("listitem").first();
    await check(control(version,"view"),"档案交付大图"); await openImage(version);
    await check(control(version,"psd"),"档案 PSD"); await check(control(version,"effect"),"档案效果图");
    await download(control(version,"psd"),psd); await download(control(version,"effect"),jpg);
    await inspectInlineLayers(version,"档案交付文件");
    await record.getByRole("button",{name:"审核记录",exact:true}).click();
    const timeline = record.getByRole("list",{name:"审稿时间线"});
    await expect(timeline).toBeVisible();
    await check(control(timeline,"view"),"档案草稿"); await openImage(timeline);
    await check(control(timeline,"psd"),"档案草稿 PSD"); await download(control(timeline,"psd"),firstPsd);
    await check(control(timeline,"effect"),"档案草稿效果图"); await download(control(timeline,"effect"),jpg);
    await inspectReviewLayers(timeline,"档案审核时间线",1);
    await record.getByRole("button",{name:"买家工单",exact:true}).click();
    const conversation = record.getByRole("log");
    await check(control(conversation,"view"),"工单交付大图"); await openImage(conversation);
    await capture("工单交付文件",control(conversation,"view"));
    currentOrder={...order,status:"in_progress",artworkReview:{id:review.jobId,status:review.status}};
    await go("/dispatch?view=hall&panel=reviews&job=file-review");
    const detail = page.getByRole("article",{name:"审稿详情"});
    const auditFiles = detail.getByRole("region",{name:"文件核验"});
    await check(control(auditFiles,"psd"),"审稿 PSD","下载 PSD"); await download(control(auditFiles,"psd"),psd);
    await inspectReviewLayers(auditFiles,"审稿文件核验",2);
    const effect = detail.getByRole("group",{name:"独立效果图操作"});
    await check(control(effect,"view"),"审稿大图","查看大图"); await openImage(effect);
    await check(control(effect,"effect"),"审稿效果图","下载效果图"); await download(control(effect,"effect"),jpg);
    await detail.locator("summary").filter({hasText:"审核记录"}).click();
    const history=detail.getByRole("list",{name:"审稿时间线"});
    const historyDraft = version => history.getByRole("listitem").filter({hasText:`提审 · V${version}`});
    await expect(historyDraft(2)).toContainText("当前待审");
    await expect(control(historyDraft(2),"layers")).toHaveCount(0);
    await inspectReviewLayers(historyDraft(1),"审稿时间线",1);
    await detail.getByRole("button",{name:"选择交付版本"}).click();
    const choice=detail.getByRole("region",{name:"选择交付稿件"});
    const picker=choice.getByRole("combobox",{name:"交付版本"});
    await expect(picker).toHaveValue("2");
    await picker.selectOption("1");
    await expect(choice).toContainText("已选旧稿 · V1，最新待审为 V2");
    await expect(control(choice,"layers")).toHaveCount(0);
    await download(control(auditFiles,"psd"),firstPsd);
    await inspectReviewLayers(auditFiles,"审稿交付选择",1);
    await choice.getByRole("button",{name:"取消"}).click();
    await download(control(auditFiles,"psd"),psd);
    await inspectReviewLayers(auditFiles,"取消后恢复最新稿",2);
    currentOrder=order;
    actor = buyer;
    await page.evaluate(user=>sessionStorage.setItem("test-user",JSON.stringify(user)),buyer);
    await go("/dispatch?view=mine&order=file-order&files=1");
    const buyerDetail = page.getByRole("dialog",{name:order.title,exact:true});
    const rows = buyerDetail.getByRole("region",{name:"交付版本记录"});
    const current = rows.locator('li[aria-current="true"]');
    const previous = rows.getByRole("listitem").filter({hasText:"首次交付"});
    await expect(current).toContainText("第 1 次返稿");
    await expect(current.locator('[data-file-action="layers"],[data-file-action="psd"]')).toHaveCount(0);
    await expect(previous).toContainText("历史");
    await expect(buyerDetail.locator('[data-file-action="layers"]')).toHaveCount(2);
    await expect(buyerDetail.locator('[data-file-action="psd"]')).toHaveCount(2);
    await expect(control(buyerDetail,"psd")).toHaveAttribute("href",base+"/source?version=1");
    await check(control(buyerDetail,"psd"),"派单 PSD"); await download(control(buyerDetail,"psd"),psd);
    const layersBox = await control(buyerDetail,"layers").boundingBox();
    const downloadBox = await control(buyerDetail,"psd").boundingBox();
    assert.ok(Math.abs(layersBox.y - downloadBox.y) < 2 && downloadBox.x > layersBox.x);
    await inspectInlineLayers(buyerDetail,"派单详情",1);
    for (const [row,label] of [[current,"本次交付"],[previous,"历次交付"]]) {
      await check(control(row,"view"),label+"大图"); await openImage(row);
      await check(control(row,"effect"),label+"效果图"); await download(control(row,"effect"),jpg);
    }
    await expect(control(previous,"psd")).toHaveAttribute("href",base+"/source?version=0");
    await check(control(previous,"psd"),"历次交付 PSD"); await download(control(previous,"psd"),firstPsd);
    await inspectInlineLayers(previous,"历次交付",0); await capture("交付记录文件操作",previous);
    currentOrder={...order,status:"delivered",confirmedAt:null};
    await page.reload(); await expect(control(previous,"layers")).toBeVisible();
    await expect(buyerDetail.locator('[data-file-action="layers"]')).toHaveCount(2);
    await expect(current.locator('[data-file-action="layers"]')).toHaveCount(0);
    await expect(buyerDetail.locator('[data-file-action="effect"],[data-file-action="psd"]')).toHaveCount(0);
    await go("/market?item=file-market");
    const listing=page.getByRole("dialog",{name:market.title});
    await check(control(listing,"psd"),"图市 PSD"); await check(control(listing,"original"),"图市原图");
    await expect.poll(()=>listing.locator("figure img").first().evaluate(img=>img.complete && img.naturalWidth>0)).toBe(true);
    await capture("图市下载",control(listing,"psd"));
    for (const [action, ext] of [["psd","psd"],["original","jpg"]]) {
      const url = ext==="psd" ? psdUrl : fileBase+"/effect.jpg";
      const before = served.filter(path=>path===url).length;
      await control(listing,action).click();
      await expect.poll(()=>served.filter(path=>path===url).length).toBeGreaterThan(before);
    }
    async function checkMarketLayers() {
      await expect(control(listing,"layers")).toHaveCount(0);
      const list = listing.getByRole("group",{name:"选择 PSD 图层"});
      await expect(list).toBeVisible();
      const figure = listing.locator("figure");
      await expect(figure).toHaveCount(1);
      const left = await figure.boundingBox(), right = await list.boundingBox();
      assert.ok(left.x + left.width <= right.x + 1);
      await list.getByRole("button").nth(1).click();
      await expect(figure.locator("figcaption")).toContainText("X 0 · Y 0");
      await list.getByRole("button").first().click();
      await expect(figure.locator("figcaption")).toHaveText("整图预览");
    }
    await checkMarketLayers();
    purchased=false; await page.reload(); await expect(listing).toBeVisible();
    await expect(listing.locator('[data-file-action="original"],[data-file-action="psd"]')).toHaveCount(0);
    await checkMarketLayers();
    assert.deepEqual(errors,[]); await context.close();
  }
  await writeFile(output+"/computed-styles.json",JSON.stringify(samples,null,2));
  console.log(samples.length+" computed styles and file-action interactions passed");
} finally { await browser.close(); }
