import {receptionIntent, type Change, type Intent} from './dispatchReception';
import {requestedHollow} from './dispatchRevisionFinish';
import {requestsIntervention} from './dispatchTicketMessages';

export function servicePilot(buyer:string) {
  return process.env.SUPPORT_V2_ENABLED==='1' && !!buyer && buyer!=='*' &&
    process.env.SUPPORT_V2_BUYERS?.split(',').some(id=>id.trim()===buyer)===true;
}

export type Decision = Intent | {kind:'reply'|'clarify'; text:string} | {kind:'choose'|'download'|'template'|'deadline'} | {kind:'handoff'; reason:string};
export type Turn = {text:string; attachments:readonly {url:string;name:string;size:number}[]};
export const transfer = '这件事需要进一步核实，已转人工客服跟进。';
export const selectOrder = '您说的是哪一单？请选择对应的图片。';
export function escalation(text:string) {
  if (/退款|退钱|退单|投诉|申诉|取消.{0,4}单|赔偿|扣费|退费|扣错|维权|没到账|不到账|退钻|议价|优惠|便宜|打折|收费|价格|加钱|费用|多少钱|差价|不满意|重画|再[做来加画出].{0,5}[套款张版份]|额外|另外一|加一套|多一套/.test(text)) return '核实争议、费用或超出原订单的要求';
  if (requestsIntervention(text) || /人工|真人|暂停|停工|停止制作|撤销订单/.test(text)) return '客户要求人工介入或暂停制作';
}

// Pass the buyer's whole brief, including protected areas. Do not splice fragments
// into model-authored instructions or silently drop an unrecognized clause.
export function boundedArtworkRepair(text:string):Change|undefined {
  if (text.length>200 || escalation(text) || !/对照原图|按照原图|按原图/.test(text)) return;
  const parts=text.trim().split(/[，,。；;\n]+/).map(s=>s.trim()).filter(Boolean);
  const keep=parts.pop();
  if (!keep || !/^(?:其他|其它|其余|[上下左右中](?:面|边|间|部)的?(?:图案|大图|文字|标题|配色|背景|底色|边框|横条)(?:和(?:中间)?(?:图案|文字|配色|横条|底色|边框))?)(?:都)?(?:保持不变|不变|不要改|别动)$/.test(keep)) return;
  const targets=new Set<string>();
  let correction=false,obstruction=false;
  for (const part of parts) {
    const clause=part.replace(/^(?:请|麻烦)?(?:对照|按照|按)原图(?:[左右](?:侧|边)[红橙黄绿青蓝紫粉黑白灰]色款)?/,'');
    if (!clause) continue;
    const edit=/^(?:请|麻烦)?(?:把|将|调整|修正|修复)?((?:顶部|底部|上方|下方|中间|左上角|右上角|左下角|右下角)?(?:的)?(?:底边|顶边|边框|脚掌|手掌|气泡|头像|标题|文字|图案|花纹|星星|爱心)(?:和(?:底边|边框|脚掌|手掌|气泡|头像|标题|文字|图案|花纹|星星|爱心))?)(?:的位置|位置|改一下|修一下|补完整|对齐)$/.exec(clause);
    if (edit && /调整|修正|修复|改一下|修一下|补完整|对齐/.test(clause)) {
      for (const name of edit[1].replace(/^(顶部|底部|上方|下方|中间|左上角|右上角|左下角|右下角)?的?/,'').split('和')) targets.add(name);
      correction=true;continue;
    }
    if (/^(?:最)?[上下左右](?:面|边|方)多了(?:一条)?(?:深色|浅色|黑色|白色)?的?边$/.test(clause)) {targets.add('边');continue;}
    const cropped=/^(?:两只|两个)?(脚掌|手掌|头像|图案|文字|花纹|星星|爱心)被裁掉(?:太多)?了?$/.exec(clause);
    if (cropped) {targets.add(cropped[1]);continue;}
    const overlap=/^(?:底下|上面|下面|顶部|底部|中间)的(图案|头像|人物|小动物|小[\p{Script=Han}]{1,2}|装饰|花纹)挡住了\s*(?:[A-Z][A-Z ]{0,30}|文字|标题|小字)$/u.exec(clause);
    if (overlap) {
      obstruction=true;targets.add(overlap[1]);targets.add('文字');targets.add('标题');continue;
    }
    if (obstruction && /^(?:想让|请让)(?:这行字|文字|标题)更清楚$/.test(clause)) continue;
    return;
  }
  if (!correction || [...targets].some(t=>keep.includes(t))) return;
  return {scope:'artwork',field:'局部对照修正',note:text.trim()};
}

function directChange(text:string):Change|undefined {
  const clean=text.replace(/^(?:请|麻烦)?(?:帮我)?(?:还是|算了，?还是)?/,'').replace(/[！!。吧]+$/,'');
  const hollow=requestedHollow(clean);
  if (typeof hollow==='boolean' && !/[，,；;\n]/.test(clean)) return {scope:'finish',field:'finish',hollow,note:hollow?'整单改为镂空。':'整单改为实底，不镂空。'};
  const preserve=/^(?:保留([深浅]?[红橙黄绿青蓝紫粉黑白灰棕米]色(?:背景|底色|部分)?)|([深浅]?[红橙黄绿青蓝紫粉黑白灰棕米]色(?:背景|底色|部分)?)保留)$/.exec(clean);
  if (preserve) return {scope:'artwork',field:'保留色',note:`保留${preserve[1]||preserve[2]}。`};
  const copy=/^把?((?:右上角|左上角|左下角|右下角|中间)?(?:文字|标题|小字))改[成为]「([\p{L}\d -]{1,40})」$/u.exec(clean);
  if (copy) return {scope:'artwork',field:copy[1]+'文案',note:`${copy[1]}改为「${copy[2]}」，其余不变。`};
  const fill=/^(?:补齐|补全|补完整)(右上角|左上角|右下角|左下角)的?(图案|星星|爱心|花纹|边框)$/.exec(clean);
  if (fill) return {scope:'artwork',field:fill[1]+fill[2],note:`补全${fill[1]}的${fill[2]}，其余不变。`};
  const parsed=receptionIntent([{text:clean,attachments:[]}]);
  if (parsed.kind==='change') return parsed.changes[0];
}

export function decideTurn(turn:Turn[], linked:boolean):Decision {
  const text=turn.map(m=>m.text).join('\n').trim();
  const reason=escalation(text);
  if (reason) return {kind:'handoff',reason};
  if (text.length>3000 || turn.length>16 || turn.flatMap(m=>m.attachments).length>3) return {kind:'handoff',reason:'请核对较长的留言及全部附件'};
  const key=text.replace(/\s/g,'').replace(/[?？。！!~～]+$/,'').replace(/^(?:你好呀?|您好|请问|在吗)[?？。！!，,]*(.+)/,'$1');
  if (!turn.some(m=>m.attachments.length)) {
    if (/^(?:你好呀?|您好|哈喽|hi|hello|(?:在线)?客服|(?:客服)?(?:在吗|有人吗|在不在|在么|在不|在嘛|有人在吗))$/i.test(key)) return {kind:'reply',text:'在的，您想咨询什么？'};
    if (/^(?:好的?|收到|谢谢[您你]?|嗯嗯?|明白了|OK)+$/i.test(key)) return {kind:'ignore'};
    if (/^(?:钻石|积分|余额)?(?:怎么|如何|在哪[里儿]?)(?:充值|充钻石|兑换充值码)(?:钻石|积分)?$/.test(key)) return {kind:'reply',text:'在个人中心打开「充值」，按页面提示获取充值码，输入后兑换即可。'};
    if (/^(?:临摹画图|临摹|画图)?(?:怎么|如何|在哪[里儿]?)(?:下单|提交需求|发布需求|临摹画图|使用网站|用这个网站)$/.test(key)) return {kind:'reply',text:'进入「临摹画图」，点「发布需求」，上传原图，选好文件类型和交付时间后确认下单。'};
    if (/^(?:通用模[板版]|通用PSD)(?:是|有|分)?(?:几|多少)层$/i.test(key)) return {kind:'reply',text:'通用模板有两层，底色和元素各一层。'};
  }
  if (!linked) return /订单|[稿画图单]|刚才|改|修|补|模板|模版|镂空|实底|进度|交付|下载|PSD|做好|好了吗|完成|DP[a-z0-9-]+/i.test(text) ? {kind:'choose'}:{kind:'unknown'};
  if (turn.some(m=>m.attachments.length)) return {kind:'unknown'};
  if (/^(?:我的|这个|这单的?)?(?:PSD|源文件)?(?:怎么|在哪[里儿]?|哪[里儿]|如何)?下载(?:PSD|源文件)?(呢|呀)?$/i.test(key)) return {kind:'download'};
  if (/^(?:我)?(?:已经|刚刚?|又)?(?:重新)?(?:上传|换|替换|更新)了?(?:新的?)?(?:PSD)?模[板版]了?$/i.test(key)) return {kind:'template'};
  if (/^(?:今天|明天)?(?:下午|晚上|上午|中午|今晚|今天|\d{1,2}点)前?(?:能不能|能|可以|能否)(?:画好|做好|完成|交付|出图)吗?$/.test(key)) return {kind:'deadline'};
  if (/^(?:我的|这张|这单)?(?:订单|图|稿子)?(?:画好了吗|做好了吗|好了吗|进度|进度怎么样了|怎么样了|状态|到哪了)$/.test(key)) return {kind:'questions',topics:['progress']};
  const changes=new Map<string,Change>();
  const lines=text.split(/[\n；;]+/).map(s=>s.trim()).filter(s=>s && !/^(?:好的|谢谢|在吗|你好|您好)[。!！?？]*$/.test(s));
  for (const line of lines) {
    const change=directChange(line);
    if (!change) {
      const parsed=receptionIntent(lines.map(text=>({text,attachments:[]})));
      if (parsed.kind==='questions' && parsed.topics.every(topic=>!['manual','refund'].includes(topic))) return parsed;
      if (/^(?:刚才那张|这张|这个)?(?:帮我)?改一下[吧。]?$/.test(text)) return {kind:'clarify',text:'具体想改哪里？可以在图上圈出来发给我。'};
      return {kind:'unknown'};
    }
    changes.set(change.field,change);
  }
  if (!changes.size) return {kind:'ignore'};
  if (changes.size>1 && changes.has('layers')) return {kind:'handoff',reason:'核对分层与画面修改范围'};
  return {kind:'change',changes:[...changes.values()]};
}
