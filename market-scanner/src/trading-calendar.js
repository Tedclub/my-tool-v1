// Shared by retrieval and scheduled ingestion.
// TWSE: https://www.twse.com.tw/holidaySchedule/holidaySchedule?queryYear=115&response=html
// Extraordinary 10/23 closure: https://www.twfhcsec.com.tw/News/NewsContent?ID=1502
const CLOSED = new Set([
  "2026-01-01", "2026-02-12", "2026-02-13", "2026-02-16", "2026-02-17",
  "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-27", "2026-04-03",
  "2026-04-06", "2026-05-01", "2026-06-19", "2026-09-25", "2026-09-28",
  "2026-10-09", "2026-10-23", "2026-10-26", "2026-12-25",
  // https://www.twse.com.tw/holidaySchedule/holidaySchedule?queryYear=116&response=html
  "2027-01-01", "2027-02-02", "2027-02-03", "2027-02-04", "2027-02-05",
  "2027-02-08", "2027-02-09", "2027-02-10", "2027-03-01", "2027-04-05",
  "2027-04-06", "2027-04-30", "2027-06-09", "2027-09-15", "2027-09-28",
  "2027-10-11", "2027-10-25", "2027-12-24", "2027-12-31"
]);

export function expectedTradeDate(now = new Date()) {
  const local = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const date = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
  // Today's market data becomes due at the existing 17:00 Asia/Taipei Cron time.
  if (local.getUTCHours() < 17) date.setUTCDate(date.getUTCDate() - 1);
  return tradingWindow(date.toISOString().slice(0, 10), 1)[0] ?? null;
}

export function tradingWindow(end, count = 30) {
  const cursor = new Date(end + "T00:00:00Z");
  if (!Number.isFinite(cursor.getTime()) || cursor.toISOString().slice(0, 10) !== end) return [];
  const days = [];
  while (days.length < count) {
    const day = cursor.toISOString().slice(0, 10);
    if (day < CALENDAR_METADATA.valid_from || day > CALENDAR_METADATA.valid_through) return [];
    if (![0, 6].includes(cursor.getUTCDay()) && !CLOSED.has(day)) days.push(day);
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return days;
}

export const CALENDAR_METADATA = Object.freeze({
  version: "TWSE-2026-2027-reviewed-2026-12-13",
  valid_from: "2026-01-01", valid_through: "2027-12-31",
  timezone: "Asia/Taipei", daily_data_due_at: "17:00",
  basis: "TWSE calendar, known extraordinary closures, and existing daily data due time",
  limit: "Future extraordinary closures require maintenance; uncovered dates fail closed."
});
