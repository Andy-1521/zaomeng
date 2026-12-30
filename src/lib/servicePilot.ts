import {receptionIntent, separateRepairFee, type Change, type Intent} from './dispatchReception';
import {requestedHollow} from './dispatchRevisionFinish';
import {repairFeeInquiry, repairFeeReply, requestsIntervention} from './dispatchTicketMessages';

export function servicePilot(buyer:string) {
  return process.env.SUPPORT_V2_ENABLED==='1' && !!buyer && buyer!=='*' &&
    process.env.SUPPORT_V2_BUYERS?.split(',').some(id=>id.trim()===buyer)===true;
}

export type Decision = Intent | {kind:'reply'|'clarify'; text:string} | {kind:'choose'|'download'|'template'|'deadline'} | {kind:'handoff'; reason:string};
export type Turn = {text:string; attachments:readonly {url:string;name:string;size:number}[]};
export const selectOrder = '您说的是哪一单？请选择对应的图片。';
export function escalation(text:string) {
  if (/退款|退钱|退单|投诉|申诉|取消.{0,4}单|赔偿|扣费|退费|扣错|维权|没到账|不到账|退钻|议价|优惠|便宜|打折|收费|价格|加钱|费用|多少钱|差价|重画|再[做来加画出].{0,5}[套款张版份]|额外|另外一|加一套|多一套/.test(text)) return '核实争议、费用或超出原订单的要求';
  if (requestsIntervention(text) || /人工|真人|暂停|停工|停止制作|撤销订单/.test(text)) return '客户要求人工介入或暂停制作';
  if (/太差了|非常不满意|受够了|不想再改|别再改了|(?:改|修)了?(?:好几|这么多|多|[两二三四五六七八九十2-9])(?:次|遍|稿).{0,8}(?:不行|不对|不满意|没好|没改好|没修好)/.test(text))
    return '客户明确表达强烈不满或反复修改仍未解决，请核实后接手';
}

// Strip only a complete expression of dissatisfaction, never an edit target or a dispute.
const qualityFeedback=/^(?:(?:这张图|这次|这个稿子|这版|这一稿|修改稿)?我?(?:还是|有点)?不(?:太)?满意|(?:怎么|为什么)?(?:上次|这次|刚才|这一稿)?(?:又|还|还是|依然)?没(?:有)?[修改]好)(?:了|呢|啊|呀)?(?:[，,。！!？?；;\s]+|$)/;
type RepairContext={returned:number;asked:boolean};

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

export function decideTurn(turn:Turn[], linked:boolean, repair?:RepairContext):Decision {
  const text=turn.map(m=>m.text).join('\n').trim();
  if (!turn.some(m=>m.attachments.length) && text.length<=3000 && turn.length<=16) {
    if (repairFeeInquiry(text)) return {kind:'reply',text:repairFeeReply};
    if (!linked) {
      const edit=separateRepairFee(text);
      if (edit && edit!==text && !escalation(edit) && parseInstructions(edit).kind==='change') return {kind:'choose'};
    }
  }
  const reason=escalation(text);
  if (reason) return {kind:'handoff',reason};
  if (text.length>3000 || turn.length>16 || turn.flatMap(m=>m.attachments).length>3) return {kind:'handoff',reason:'请核对较长的留言及全部附件'};
  const detail=turn.map(m=>m.text.trim().replace(qualityFeedback,'')).join('\n').trim();
  if (turn.some(m=>qualityFeedback.test(m.text.trim()))) {
    if (!linked) return {kind:'choose'};
    if (repair && repair.returned>=2) return {kind:'handoff',reason:`已交付 ${repair.returned} 次返稿，客户仍表示未解决，请对照前后稿件接手`};
    if (turn.some(m=>m.attachments.length)) return {kind:'unknown'};
    if (!detail && !repair?.asked) return {kind:'clarify',text:'您觉得哪一处还不对？可以告诉我想改成什么样，或者圈出来发给我。'};
    const edit=parseInstructions(detail);
    if (edit.kind==='change' || edit.kind==='handoff') return edit;
    return repair?.asked ? {kind:'handoff',reason:'已追问修改位置，仍无法确认客户要求，请接手核实'} : {kind:'unknown'};
  }
  if (/不满意/.test(text)) return {kind:'handoff',reason:'客户对结果不满意，需核实具体问题'};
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
  return parseInstructions(text);
}

function parseInstructions(text:string):Decision {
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
