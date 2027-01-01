/**
 * Full IANA time zone list for account settings.
 *
 * "24 time zones" is the hour-offset intuition; real zones are named IANA
 * regions (~400) because offsets alone do not encode daylight-saving rules.
 * `Intl.supportedValuesOf("timeZone")` is the browser/Node source of truth;
 * the fallback list keeps the common zones available on older runtimes.
 */

export type TimeZoneChoice = {
  value: string;
  offsetMinutes: number;
  offsetLabel: string;
  region: string;
};

const FALLBACK_TIME_ZONES = [
  "Pacific/Honolulu", "Pacific/Pago_Pago", "America/Anchorage", "America/Los_Angeles",
  "America/Denver", "America/Chicago", "America/New_York", "America/Sao_Paulo",
  "Atlantic/Reykjavik", "Europe/London", "Europe/Paris", "Europe/Berlin",
  "Europe/Moscow", "Africa/Cairo", "Africa/Johannesburg", "Asia/Jerusalem",
  "Asia/Dubai", "Asia/Karachi", "Asia/Kolkata", "Asia/Kathmandu",
  "Asia/Dhaka", "Asia/Bangkok", "Asia/Shanghai", "Asia/Hong_Kong",
  "Asia/Singapore", "Asia/Tokyo", "Asia/Seoul", "Australia/Perth",
  "Australia/Adelaide", "Australia/Sydney", "Pacific/Auckland",
];

/** Localized names for the common zones, used as search aliases only. */
export const COMMON_TIME_ZONE_NAMES: Record<string, string> = {
  "Asia/Shanghai": "settings.display.timezone.beijing",
  "Asia/Hong_Kong": "settings.display.timezone.hongKong",
  "Asia/Tokyo": "settings.display.timezone.tokyo",
  "Europe/London": "settings.display.timezone.london",
  "America/New_York": "settings.display.timezone.newYork",
  "America/Los_Angeles": "settings.display.timezone.losAngeles",
};

export function formatUtcOffset(minutes: number): string {
  if (minutes === 0) return "UTC+00:00";
  const sign = minutes > 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

function offsetMinutesOf(timeZone: string, now: Date): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
      .formatToParts(now);
    const name = parts.find((part) => part.type === "timeZoneName")?.value ?? "";
    const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(name);
    if (!match) return name === "GMT" ? 0 : null;
    const sign = match[1] === "-" ? -1 : 1;
    return sign * (Number(match[2]) * 60 + Number(match[3] ?? 0));
  } catch {
    return null;
  }
}

export function listTimeZoneChoices(deviceTimeZone?: string, now: Date = new Date()): TimeZoneChoice[] {
  let supported: string[] = [];
  try {
    if (typeof Intl.supportedValuesOf === "function") {
      supported = Intl.supportedValuesOf("timeZone");
    }
  } catch {
    supported = [];
  }
  const zones = Array.from(new Set([
    ...supported,
    ...FALLBACK_TIME_ZONES,
    ...(deviceTimeZone ? [deviceTimeZone] : []),
  ]));
  const choices: TimeZoneChoice[] = [];
  for (const value of zones) {
    const offsetMinutes = offsetMinutesOf(value, now);
    if (offsetMinutes === null) continue;
    choices.push({
      value,
      offsetMinutes,
      offsetLabel: formatUtcOffset(offsetMinutes),
      region: value.split("/")[0] ?? value,
    });
  }
  return choices.sort((a, b) => a.offsetMinutes - b.offsetMinutes || a.value.localeCompare(b.value, "en"));
}
