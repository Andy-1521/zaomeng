type Work = { version: number; ticketNo?: number | null };
type Draft = { version: number; checks?: Record<string, unknown> | null };

// Before delivery, buyer events are order edits. After dispatch, they withdraw
// only the matching automatic phase, even when notes have advanced its version.
export function withdrawnRepair<T extends Work & {clientId:string}>(phases:T[], event:{version:number;kind:string}) {
  if (event.kind!=='buyer') return;
  const phase=phases.findLast(p=>p.version<=event.version);
  if (phase?.ticketNo && phase.clientId.startsWith('auto')) return phase;
}

// A handoff, retry or message advances the job version without submitting artwork.
export function reviewRounds(drafts: Draft[], work: Work[] = [], approvals: {version:number}[] = []) {
  const phases = [...work].sort((a, b) => a.version - b.version);
  const phaseAt = (version: number) => phases.findLast(phase => phase.version <= version);
  function phaseId(event: Event) {
    const start = phaseAt(event.version)?.version ?? 0;
    if (event.kind === 'reassign') {
      const next = phases.find(phase => phase.version > event.version);
      // Reassignments record the version before the handoff. A handoff at Vn can
      // follow approval of Vn or be made when opening the Vn+1 revision itself.
      if (next?.version === event.version + 1 || approvals.some(d=>d.version >= start && d.version <= event.version)) {
        return next ? String(next.version) : 'unassigned';
      }
    }
    return String(start);
  }
  const submissions = new Map<number, number>();
  const counts = new Map<number, number>();
  for (const draft of [...drafts].sort((a, b) => a.version - b.version)) {
    if (draft.checks?.supersededBeforeReview === true || submissions.has(draft.version)) continue;
    const start = phaseAt(draft.version)?.version ?? 0;
    const number = (counts.get(start) ?? 0) + 1;
    counts.set(start, number);
    submissions.set(draft.version, number);
  }
  return { phases, phaseAt, phaseId, counts, submissions };
}

const priority = { request: 0, start: 1, draft: 2, failure: 3, handling: 4, return: 5, approval: 6, reassign: 7 };
type Event = { kind: keyof typeof priority; version: number };

// Staff can create the request and upload Vn in the same transaction.
export function compareReviewEvents(a: Event, b: Event) {
  return a.version - b.version || priority[a.kind] - priority[b.kind];
}
