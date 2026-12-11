/**
 * Parses a weekly wall-clock window and tests a moment against it. No I/O: the clock is injected,
 * and the wall-clock fields come from `Intl`, so daylight-saving transitions are correct.
 *
 * Format: `<days> <HH:MM>-<HH:MM> <IANA zone>`, for example `Mon-Fri 08:00-19:00 America/New_York`.
 */

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export type PerfSchedule = {
  /** Weekdays the window starts on, 0 = Sunday through 6 = Saturday. */
  days: ReadonlySet<number>;
  /** Minutes after midnight; start is inclusive. */
  start: number;
  /** Minutes after midnight; end is exclusive. */
  end: number;
  zone: string;
};

const fail = (text: string, detail: string): never => {
  throw new Error(`invalid perf schedule "${text}": ${detail}`);
};

const dayIndex = (text: string, name: string): number => {
  const index = DAY_NAMES.findIndex((day) => day.toLowerCase() === name.toLowerCase());
  if (index < 0) fail(text, `unknown day "${name}"`);
  return index;
};

/** Parses `*`, a single name, a comma list, or a range (which may wrap, `Sat-Mon`). */
const parseDays = (text: string, token: string): Set<number> => {
  if (token === '*') return new Set([0, 1, 2, 3, 4, 5, 6]);
  const days = new Set<number>();
  for (const piece of token.split(',')) {
    const dash = piece.indexOf('-');
    if (dash < 0) {
      days.add(dayIndex(text, piece));
      continue;
    }
    const start = dayIndex(text, piece.slice(0, dash));
    const end = dayIndex(text, piece.slice(dash + 1));
    for (let day = start; day !== (end + 1) % 7; day = (day + 1) % 7) days.add(day);
    days.add(end);
  }
  return days;
};

const parseMinutes = (text: string, token: string): number => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(token);
  if (match === null) return fail(text, `bad time "${token}"`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) fail(text, `bad time "${token}"`);
  return hour * 60 + minute;
};

const parseZone = (text: string, token: string): string => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: token });
  } catch {
    fail(text, `unknown zone "${token}"`);
  }
  return token;
};

export function parsePerfSchedule(text: string): PerfSchedule {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 3) fail(text, 'expected "<days> <HH:MM>-<HH:MM> <IANA zone>"');
  const [daysToken = '', timeToken = '', zoneToken = ''] = parts;

  const dash = timeToken.indexOf('-');
  if (dash < 0) fail(text, `bad time range "${timeToken}"`);
  const start = parseMinutes(text, timeToken.slice(0, dash));
  const end = parseMinutes(text, timeToken.slice(dash + 1));
  if (start === end) fail(text, 'start and end are equal');

  return { days: parseDays(text, daysToken), start, end, zone: parseZone(text, zoneToken) };
}

/** The weekday (0 = Sunday) and minute after midnight at `now`, in the schedule's zone. */
const zonedClock = (now: Date, zone: string): { day: number; minute: number } => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const field = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  const day = DAY_NAMES.findIndex((name) => name === field('weekday'));
  const minute = Number(field('hour')) * 60 + Number(field('minute'));
  return { day, minute };
};

/**
 * True inside the window. A window whose end is before its start wraps past midnight; the day check
 * then applies to the day the window started, so a Friday-night window covers early Saturday.
 */
export function isWithinSchedule(schedule: PerfSchedule, now: Date): boolean {
  const { day, minute } = zonedClock(now, schedule.zone);
  if (schedule.start < schedule.end) {
    return schedule.days.has(day) && minute >= schedule.start && minute < schedule.end;
  }
  const previousDay = (day + 6) % 7;
  return (
    (schedule.days.has(day) && minute >= schedule.start) ||
    (schedule.days.has(previousDay) && minute < schedule.end)
  );
}
