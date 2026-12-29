import { DEFAULT_QUOTA_TIMEZONE } from "@yoshiyoshi/shared";

export function validateQuotaTimeZone(rawTimeZone: string): string {
  const trimmed = rawTimeZone.trim();
  if (trimmed.length === 0) {
    throw new RangeError("Quota timezone must not be empty");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
  } catch (cause) {
    throw new RangeError(`Invalid IANA quota timezone: ${trimmed}`, { cause });
  }
  return trimmed;
}

/**
 * Formats a Date into `YYYY-MM-DD` under the configured IANA timezone
 * (defaults to `"Asia/Tokyo"`).
 */
export function computeQuotaDayBucket(
  now: Date = new Date(),
  timeZone: string = DEFAULT_QUOTA_TIMEZONE,
): string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(now);
  let year = "";
  let month = "";
  let day = "";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
  }
  if (!/^\d{4}$/.test(year) || !/^\d{2}$/.test(month) || !/^\d{2}$/.test(day)) {
    throw new Error(
      `Failed to compute YYYY-MM-DD day_bucket for timeZone=${timeZone}`,
    );
  }
  return `${year}-${month}-${day}`;
}
