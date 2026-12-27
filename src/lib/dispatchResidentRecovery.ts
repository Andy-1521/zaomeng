import { createHash } from 'node:crypto';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const isId = (id:unknown):id is string => typeof id === 'string' && uuid.test(id);

// The workstation owner reconciles the provider separately. Persist only a digest of
// the private attestation, in a fixed key order independent of the file's formatting.
export function readResidentRecovery(raw = process.env.DISPATCH_RESIDENT_RECOVERY, now = Date.now()) {
  if (!raw || raw.length > 4096) return null;
  let value:unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const {jobId,orderId,orderNumber,adminId,providerRequestId,failedRequestSha256,paidUsd,failedVersion,mode,until} =
    value as Record<string,unknown>;
  const proof = {jobId,orderId,orderNumber,adminId,providerRequestId,failedRequestSha256,paidUsd,failedVersion,mode,until};
  if (Object.keys(value).length !== Object.keys(proof).length || !isId(jobId) || !isId(orderId) || !isId(adminId) ||
      !isId(providerRequestId) || typeof orderNumber !== 'string' || !orderNumber.startsWith('DP') || !isId(orderNumber.slice(2)) ||
      typeof failedRequestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(failedRequestSha256) ||
      typeof paidUsd !== 'number' || !Number.isFinite(paidUsd) || paidUsd <= 0 || failedVersion !== 2 || mode !== 'paid_no_image' ||
      typeof until !== 'number' || !Number.isSafeInteger(until) || !(now < until && until - now <= 86_400_000)) return null;
  const sha256 = createHash('sha256').update(JSON.stringify(proof)).digest('hex');
  return { jobId, orderId, orderNumber, adminId, until, audit:`\n[resident:paid_no_image admin=${adminId} sha256=${sha256}]` };
}
