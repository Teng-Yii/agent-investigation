/** Beijing uses UTC+08:00. The published tariff always treats weekends as off-peak. */
const publicHolidays: Record<number, readonly string[]> = {
  // State Council published holiday periods: https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html
  2026: [
    "01-01/01-03",
    "02-15/02-23",
    "04-04/04-06",
    "05-01/05-05",
    "06-19/06-21",
    "09-25/09-27",
    "10-01/10-07",
  ],
  // https://www.gov.cn/zhengce/content/202611/content_7085101.htm
  2027: [
    "01-01/01-03",
    "02-05/02-13",
    "04-03/04-05",
    "05-01/05-05",
    "06-09/06-09",
    "09-15/09-15",
    "10-01/10-07",
  ],
};
type TimeWindow = "peak" | "off-peak" | "upper-bound";
function period(timestamp: number): TimeWindow {
  const beijing = new Date(timestamp + 8 * 3600000);
  const day = beijing.getUTCDay(),
    hour = beijing.getUTCHours();
  if (
    day === 0 ||
    day === 6 ||
    hour < 9 ||
    (hour >= 12 && hour < 14) ||
    hour >= 18
  )
    return "off-peak";
  const calendar = publicHolidays[beijing.getUTCFullYear()];
  if (!calendar) return "upper-bound";
  const date = beijing.toISOString().slice(5, 10);
  return calendar.some((range) => {
    const [begin, end] = range.split("/");
    return date >= begin && date <= end;
  })
    ? "off-peak"
    : "peak";
}
export function deepseekWindow(
  dispatchedAt: number,
  finishedAt: number,
): TimeWindow {
  if (
    !Number.isFinite(dispatchedAt) ||
    !Number.isFinite(finishedAt) ||
    finishedAt < dispatchedAt ||
    finishedAt - dispatchedAt > 24 * 3600000
  )
    return "upper-bound";
  const slot = period(dispatchedAt);
  // The vendor does not specify which timestamp bills a request spanning a tariff change.
  for (
    let hour = (Math.floor(dispatchedAt / 3600000) + 1) * 3600000;
    hour <= finishedAt;
    hour += 3600000
  )
    if (period(hour) !== slot) return "upper-bound";
  return slot;
}
