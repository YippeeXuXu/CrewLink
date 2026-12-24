export const USAGE_WEEKS = 52;
export const localDateKey = value => {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
// Calendar arithmetic preserves local days across DST. The final column is this week.
export function usageCalendar(now = new Date(), { weeks = USAGE_WEEKS } = {}) {
  const count = Number.isInteger(weeks) && weeks > 0 ? weeks : USAGE_WEEKS;
  const day = new Date(now); day.setHours(0, 0, 0, 0);
  const length = (count - 1) * 7 + (day.getDay() + 6) % 7 + 1;
  day.setDate(day.getDate() - (day.getDay() + 6) % 7 - (count - 1) * 7);
  return Array.from({ length }, () => {
    const date = localDateKey(day); day.setDate(day.getDate() + 1);
    return { date, inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, requestCount: 0, missingCount: 0, unreportedCount: 0 };
  });
}
