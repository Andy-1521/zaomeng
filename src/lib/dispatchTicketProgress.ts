import type { AccountProfile } from './accountIdentity';

export type TicketReview = {
  ticketNo: number;
  version: number;
  at: string | null;
  by?: AccountProfile;
} & ({kind:'assigned'; automatic?:boolean} | {kind: 'withdrawn' | 'reassigned' | 'interrupted' | 'question' | 'returned' | 'plate'} | {kind:'started'; plate?:boolean} | {
  kind: 'submitted'; number: number; handEdited?: boolean; deliveryVersion?: number;
});

export type TicketProgress = {
  ticketNo: number;
  stage: 'assigned' | 'working' | 'paused' | 'review';
  reviewCount: number;
};

type TicketJob = {
  ticketNo: number | null;
  status: string;
  mode: 'manual' | 'automation';
  manualStarted: boolean;
  liveLease: boolean;
  workerStage: string | null;
  reviewCount: number;
};

export function ticketProgressFor(job: TicketJob): TicketProgress | null {
  if (!job.ticketNo) return null;
  let stage: TicketProgress['stage'];
  switch (job.status) {
    case 'queued': stage = 'assigned'; break;
    case 'processing': {
      const active = job.mode === 'manual' ? job.manualStarted
        : job.liveLease && job.workerStage !== 'reconnecting' && job.workerStage !== 'capacity_wait';
      stage = active ? 'working' : 'paused';
      break;
    }
    case 'failed': stage = 'paused'; break;
    case 'review': stage = 'review'; break;
    default: return null;
  }
  return {ticketNo: job.ticketNo, stage, reviewCount: job.reviewCount};
}

export function buyerTicketProgress(progress?: TicketProgress|null): TicketProgress|null {
  if (!progress) return null;
  return {ticketNo:progress.ticketNo,stage:progress.stage==='review'?'working':progress.stage,reviewCount:0};
}

export function ticketProgressLabel(progress: TicketProgress, buyer=false) {
  if (buyer) return {assigned:'已收到',working:'修改中',review:'修改中',paused:'待跟进'}[progress.stage];
  return {assigned: '待画师接手', working: '画师已接手', paused: '待平台跟进', review: '修改稿待审核'}[progress.stage];
}
