// Fixtures contain up to four timetables and twenty news articles.
// Reject oversized refreshes before any fan-out so the previous data stays available.
export const MAX_SCHEDULES = 24;
export const MAX_ARTICLES = 80;

export function checkBatch(count: number, limit: number, label: string): void {
  if (count > limit) throw new Error(`${label} exceeds sync limit (${count} > ${limit})`);
}
