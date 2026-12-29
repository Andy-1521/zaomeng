import { and, eq } from 'drizzle-orm';
import { type ArtistUsage, summarizeUsage, usageFields } from '@/lib/dispatchArtistUsage';
import { getDb } from './client';
import { artistUsage, automationJobs as jobs } from './shared/dispatchAutomationSchema';

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0];

// The caller has updated and locked the job with its live lease. Only the server knows its attempt number.
export async function saveArtistUsage(tx: Transaction, jobId: string, usage: ArtistUsage, complete: boolean) {
  const [job] = await tx.select({attempt: jobs.attempt, previous: artistUsage.usage}).from(jobs)
    .leftJoin(artistUsage, and(eq(artistUsage.jobId, jobs.id), eq(artistUsage.attempt, jobs.attempt)))
    .where(eq(jobs.id, jobId));
  // An older heartbeat can arrive after a newer one. A reused image and a cached token are not new spend.
  const merged = {...usage};
  if (job.previous) {
    for (const key of usageFields) {
      if (job.previous[key] !== undefined) merged[key] = Math.max(job.previous[key], usage[key] ?? 0);
    }
    if (!complete && usageFields.every(key => merged[key] === job.previous![key])) return;
  }
  await tx.insert(artistUsage).values({jobId, attempt: job.attempt, usage: merged, complete})
    .onDuplicateKeyUpdate({set: {usage: merged, complete}});
}

export async function orderArtistUsage(orderId: string) {
  const db = await getDb();
  const reports = await db.select({attempts: jobs.attempt, usage: artistUsage.usage, complete: artistUsage.complete})
    .from(jobs).innerJoin(artistUsage, eq(artistUsage.jobId, jobs.id)).where(eq(jobs.orderId, orderId));
  return summarizeUsage(reports[0]?.attempts ?? 0, reports);
}
