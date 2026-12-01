export const POINTS_CREDIT = '管理员调增积分';
export const POINTS_DEBIT = '管理员调减积分';

export function validPoints(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
}
