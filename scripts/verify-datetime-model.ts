/**
 * Date/time model guard — `npm run check:datetime`.
 *
 * One global model (see AGENTS.md「Date & timezone contract」):
 * - Business dates/times are wall-clock parts stored in UTC, never instants:
 *   `parseDateTimeInputToUtc` keeps `YYYY-MM-DD HH:mm[:ss]` exactly as entered.
 * - `postedAt` is the effective day; when it is date-only it inherits the
 *   trade clock so both dates participate in same-day ordering.
 * - Editing through a date-only form keeps a stored clock on the same day.
 * - The AI text parser must not drop an explicit clock time.
 */
import {
  formatDateUtc,
  hasTimeOfDayUtc,
  parseDateTimeInputToUtc,
  preserveTimeOfDayUtc,
  resolvePostedAtUtc,
} from "../src/lib/date-utils";
import { normalizeDate } from "../src/lib/ai/parser";

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
  if (condition) return;
  failures += 1;
  console.error(`[check:datetime] FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}
const iso = (d: Date | null) => (d ? d.toISOString() : "null");

check("parse date+time", iso(parseDateTimeInputToUtc("2026-12-16 14:30:05")) === "2026-12-16T14:30:05.000Z");
check("parse date only", iso(parseDateTimeInputToUtc("2026/12/16")) === "2026-12-16T00:00:00.000Z");
check("parse cn date+time", iso(parseDateTimeInputToUtc("2026年12月16日 09:05")) === "2026-12-16T09:05:00.000Z");
check("parse T separator", iso(parseDateTimeInputToUtc("2026-12-16T23:59")) === "2026-12-16T23:59:00.000Z");
check(
  "reject invalid",
  parseDateTimeInputToUtc("2026-02-30") === null && parseDateTimeInputToUtc("not a date") === null,
);

const trade = parseDateTimeInputToUtc("2026-12-16 14:30:05")!;
const postedDay = parseDateTimeInputToUtc("2026-12-17")!;
const postedWithTime = parseDateTimeInputToUtc("2026-12-17 08:15")!;

check("hasTimeOfDay", hasTimeOfDayUtc(trade) && !hasTimeOfDayUtc(postedDay));
check("postedAt missing keeps trade clock", iso(resolvePostedAtUtc(trade, null)) === "2026-12-16T14:30:05.000Z");
check("postedAt own clock wins", iso(resolvePostedAtUtc(trade, postedWithTime)) === "2026-12-17T08:15:00.000Z");
check(
  "postedAt date-only inherits trade clock",
  iso(resolvePostedAtUtc(trade, postedDay)) === "2026-12-17T14:30:05.000Z",
);
check("formatDateUtc day part", formatDateUtc(resolvePostedAtUtc(trade, postedDay)) === "2026-12-17");

check(
  "edit same day keeps clock",
  iso(preserveTimeOfDayUtc(parseDateTimeInputToUtc("2026-12-16")!, trade)) === iso(trade),
);
check(
  "edit new day resets clock",
  iso(preserveTimeOfDayUtc(parseDateTimeInputToUtc("2026-12-18")!, trade)) === "2026-12-18T00:00:00.000Z",
);
check(
  "edit with clock wins",
  iso(preserveTimeOfDayUtc(parseDateTimeInputToUtc("2026-12-16 20:00")!, trade)) === "2026-12-16T20:00:00.000Z",
);

const now = parseDateTimeInputToUtc("2026-12-17")!;
check(
  "ai parser keeps clock",
  normalizeDate("2026-12-16 14:30:05", "消费 2026-12-16 14:30:05", now) === "2026-12-16 14:30:05",
);
check("ai parser keeps hh:mm", normalizeDate("2026/12/16 09:05", "", now) === "2026-12-16 09:05");
check("ai parser date only", normalizeDate("2026-12-16", "", now) === "2026-12-16");

if (failures > 0) {
  console.error(`\n[check:datetime] ${failures} assertion(s) failed — see AGENTS.md「Date & timezone contract」.`);
  process.exit(1);
}
console.log("[check:datetime] ok — date/time model assertions passed.");
