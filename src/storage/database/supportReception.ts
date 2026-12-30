import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { receptionIntent } from '@/lib/dispatchReception';
import { replyText } from '@/lib/dispatchServiceReply';
import { repairFeeInquiry, repairFeeReply } from '@/lib/dispatchTicketMessages';
import { isImageOnly, requiresInitialPsdPair } from '@/lib/dispatchTemplates';
import { revisionHollow } from '@/lib/dispatchRevisionFinish';
import { cancellationPending } from '@/lib/dispatchCancellation';
import { getDb } from './client';
import { classifyQuestion, productionStage, replyTemplate } from './dispatchReception';
import { generalFeedback } from './supportTicketManager';
import { handoffSupport } from './supportPilot';
import { dispatchOrders as orders, supportMessages as messages, supportTickets as tickets } from './shared/schema';
import { automationJobs as jobs } from './shared/dispatchAutomationSchema';

const numberPattern = /DP[a-z0-9-]{5,48}/ig;
const service = 'system:support';
const askNumber = '请发一下临摹画图里的完整订单号（DP 开头），我帮您查一下。';
const progress: Record<string,string> = {
  pending_assignment:'已收到订单，等待开始制作。', in_progress:'订单正在处理中。',
  delivered:'已交付，您可以到临摹画图里查看成稿。', completed:'订单已确认收货。', cancelled:'订单已取消。',
};

async function answer(userId:string, text:string, previous:string, image:boolean) {
  if (image) return null;
  if (repairFeeInquiry(text)) return repairFeeReply;
  const numbers = text.match(numberPattern) ?? [];
  const question = text.replace(numberPattern,'').replace(/^(?:我的)?订单号?[：:，,\s]*/, '').replace(/^[：:，,\s]+/,'').trim();
  const key = question.replace(/\s/g,'').replace(/[?？。！!~～]+$/,'');
  if (numbers.length>1 || /退款|退单|投诉|取消|人工|转接|扣错|扣了|没到账|不到账|失败|出错|无法|异常|有问题/.test(text)) return null;
  if (/^(?:(?:你好呀?|您好|请问)[，,]?)?(?:客服)?(?:在吗|有人吗|在不在|在么|在不|在嘛|有人在吗)$|^(?:你好呀?|您好|客服|哈喽|hi|hello)$/i.test(key)) return '您好，在的。有什么可以帮您？';
  if (/^(?:谢谢[您你]?|好的|收到|明白了|辛苦了)$/.test(key)) return '不客气，有问题随时留言。';
  if (/^(?:请问)?(?:钻石|积分|余额)?(?:怎么|如何|在哪[里儿]?)(?:充值|充钻石|兑换充值码)(?:钻石|积分)?$/.test(key))
    return '请打开个人中心的「充值」，按页面提示获取充值码，再输入充值码兑换。';
  if (/^(?:请问)?(?:临摹画图|临摹|画图)?(?:怎么|如何|在哪[里儿]?)(?:下单|提交需求|发布需求|临摹画图)$/.test(key))
    return '进入「临摹画图」，点「发布需求」，上传原图，选好交付时间和文件类型后确认下单。';
  if (/^(?:请问)?(?:通用模[板版]|通用PSD)(?:是|有|分)?(?:几|多少)层$/i.test(key)) return '通用模板交付两层 PSD，底色和元素各一层。';
  if (/^(?:请问)?(?:怎么|如何|在哪[里儿]?)下载(?:PSD|源文件)$/i.test(key)) return '含 PSD 的订单确认收货后，打开订单详情，在交付文件中下载源文件。';

  const prior = previous.match(numberPattern) ?? [];
  const number = numbers[0] || (prior.length===1 ? prior[0] : undefined);
  const inquiry = !key && numbers.length ? previous.replace(numberPattern,'').trim() || '进度怎么样了？' : question;
  let intent = receptionIntent([{text:inquiry,attachments:[]}]);
  if (/^(?:查下|查询|看看|查一下)?(?:我的|这单)?(?:订单)?(?:进度|状态|进展|到哪了|好了吗|怎么样了)[?？。]*$/.test(inquiry))
    intent = {kind:'questions',topics:['progress']};
  if (intent.kind==='unknown') intent=await classifyQuestion(inquiry);
  if (intent.kind!=='questions' || intent.topics.some(topic=>['manual','refund','submissions'].includes(topic))) return null;
  if (!number) return askNumber;
  const [row] = await (await getDb()).select({order:orders,job:jobs}).from(orders).leftJoin(jobs,eq(jobs.orderId,orders.id))
    .where(and(eq(orders.userId,userId),eq(orders.orderNumber,number))).limit(1);
  if (!row) return '没查到您账号下的这笔订单，请核对完整订单号。';
  const {order,job}=row;
  if (order.interventionMessageId || cancellationPending(order.cancellationHistory) || job?.status==='failed') return null;
  const delivery=isImageOnly(order.materialTemplate)?'image':requiresInitialPsdPair(order.materialTemplate)?'psd':null;
  const stage=productionStage(job ?? undefined);
  const answers=intent.topics.map(topic=>{
    if (topic==='progress' && !stage) return progress[order.status];
    return replyText(topic,{status:order.status,stage,delivery,revision:order.requirementsRevision,
      hollow:revisionHollow(job?.checks) ?? order.hollow,template:replyTemplate(order.material,order.materialTemplate,userId)});
  });
  return answers.every(Boolean) ? [...new Set(answers)].join('') : null;
}

// Save the question first. No network call holds the ticket lock. A newer
// turn or a staff takeover invalidates an in-flight answer.
export async function receiveSupportMessage(id:string,userId:string,clientId:string|null) {
  const db=await getDb();
  const condition=and(generalFeedback,eq(tickets.id,id),eq(tickets.userId,userId),eq(tickets.status,'pending'));
  const [ticket]=await db.select().from(tickets).where(condition);
  if (!ticket || (ticket.handledBy && ticket.handledBy!==service) || (!ticket.handledBy && ticket.adminNote)) return;
  const tail=await db.select().from(messages).where(eq(messages.ticketId,id)).orderBy(desc(messages.sequence)).limit(9);
  const latest=tail[0];
  if ((latest?.clientId ?? null)!==clientId || (latest && latest.role!=='customer')) return;
  const previous=latest ? tail.find((m,i)=>i>0 && m.role==='customer')?.body ?? ticket.description : '';
  // A number on its own completes the previous question only if we requested it.
  const lastReference=tail.slice(1).find(m=>m.role==='customer' && m.body.match(numberPattern))?.body ?? ticket.description;
  const context = ticket.adminNote===askNumber ? previous : (lastReference.match(numberPattern) ?? []).join(' ');
  const response=await answer(userId,latest?.body ?? ticket.description,context,!!(latest ?? ticket).attachments?.length)
    .catch(()=>{ console.warn('[Support] 自动接待未能作答，转人工'); return null; });
  await db.transaction(async tx=>{
    const [current]=await tx.select().from(tickets).where(condition).for('update');
    if (!current || current.handledBy!==ticket.handledBy) return;
    const [last]=await tx.select({seq:messages.sequence}).from(messages).where(eq(messages.ticketId,id)).orderBy(desc(messages.sequence)).limit(1);
    if (last?.seq!==latest?.sequence) return;
    if (!response || (clientId && tail[1]?.role!=='staff')) return handoffSupport(tx,id);
    await tx.insert(messages).values({ticketId:id,role:'staff',clientId:randomUUID(),body:response,attachments:[]});
    await tx.update(tickets).set({adminNote:response,status:'processing',handledBy:service,
      handledAt:sql`UTC_TIMESTAMP()`,updatedAt:sql`UTC_TIMESTAMP()`}).where(condition);
  });
}
