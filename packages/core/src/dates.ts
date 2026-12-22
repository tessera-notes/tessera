// Date formatting and parsing with moment.js tokens, which Obsidian uses for daily notes,
// templates and unique notes. English names only.

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0");

function ordinal(n: number) {
  const s = n % 100;
  if (s >= 11 && s <= 13) return `${n}th`;
  return n + (["th", "st", "nd", "rd"][n % 10] ?? "th");
}

/** ISO week number and ISO week year. */
function isoWeek(d: Date): [week: number, year: number] {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return [Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7), t.getUTCFullYear()];
}

/** Locale week (Sunday start, week containing Jan 1 is week 1), as moment's "w" in English. */
function localeWeek(d: Date): [week: number, year: number] {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const sat = new Date(t);
  sat.setDate(t.getDate() + (6 - t.getDay()));
  const year = sat.getFullYear();
  const jan1 = new Date(year, 0, 1);
  const firstSun = new Date(jan1);
  firstSun.setDate(1 - jan1.getDay());
  return [Math.floor((t.getTime() - firstSun.getTime()) / (7 * 86400000)) + 1, year];
}

function dayOfYear(d: Date) {
  const start = new Date(d.getFullYear(), 0, 1);
  return (
    Math.round(
      (new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - start.getTime()) / 86400000,
    ) + 1
  );
}

const TOKEN =
  /\[([^\]]*)\]|YYYYYY|YYYY|YY|Q|MMMM|MMM|MM|Mo|M|DDDD|DDDo|DDD|Do|DD|D|dddd|ddd|dd|do|d|E|e|WW|Wo|W|ww|wo|w|GGGG|gggg|HH|H|hh|h|kk|k|mm|m|ss|s|SSS|SS|S|A|a|X|x|ZZ|Z/g;

export function formatDate(d: Date, format: string): string {
  return format.replace(TOKEN, (tok, literal: string | undefined) => {
    if (literal !== undefined) return literal;
    const h = d.getHours();
    switch (tok) {
      case "YYYYYY":
        return (d.getFullYear() < 0 ? "-" : "+") + pad(d.getFullYear(), 6);
      case "YYYY":
        return pad(d.getFullYear(), 4);
      case "YY":
        return pad(d.getFullYear() % 100);
      case "Q":
        return String(Math.floor(d.getMonth() / 3) + 1);
      case "MMMM":
        return MONTHS[d.getMonth()]!;
      case "MMM":
        return MONTHS[d.getMonth()]!.slice(0, 3);
      case "MM":
        return pad(d.getMonth() + 1);
      case "Mo":
        return ordinal(d.getMonth() + 1);
      case "M":
        return String(d.getMonth() + 1);
      case "DDDD":
        return pad(dayOfYear(d), 3);
      case "DDDo":
        return ordinal(dayOfYear(d));
      case "DDD":
        return String(dayOfYear(d));
      case "Do":
        return ordinal(d.getDate());
      case "DD":
        return pad(d.getDate());
      case "D":
        return String(d.getDate());
      case "dddd":
        return DAYS[d.getDay()]!;
      case "ddd":
        return DAYS[d.getDay()]!.slice(0, 3);
      case "dd":
        return DAYS[d.getDay()]!.slice(0, 2);
      case "do":
        return ordinal(d.getDay());
      case "d":
      case "e":
        return String(d.getDay());
      case "E":
        return String(d.getDay() || 7);
      case "WW":
        return pad(isoWeek(d)[0]);
      case "Wo":
        return ordinal(isoWeek(d)[0]);
      case "W":
        return String(isoWeek(d)[0]);
      case "ww":
        return pad(localeWeek(d)[0]);
      case "wo":
        return ordinal(localeWeek(d)[0]);
      case "w":
        return String(localeWeek(d)[0]);
      case "GGGG":
        return pad(isoWeek(d)[1], 4);
      case "gggg":
        return pad(localeWeek(d)[1], 4);
      case "HH":
        return pad(h);
      case "H":
        return String(h);
      case "hh":
        return pad(h % 12 || 12);
      case "h":
        return String(h % 12 || 12);
      case "kk":
        return pad(h || 24);
      case "k":
        return String(h || 24);
      case "mm":
        return pad(d.getMinutes());
      case "m":
        return String(d.getMinutes());
      case "ss":
        return pad(d.getSeconds());
      case "s":
        return String(d.getSeconds());
      case "SSS":
        return pad(d.getMilliseconds(), 3);
      case "SS":
        return pad(Math.floor(d.getMilliseconds() / 10));
      case "S":
        return String(Math.floor(d.getMilliseconds() / 100));
      case "A":
        return h < 12 ? "AM" : "PM";
      case "a":
        return h < 12 ? "am" : "pm";
      case "X":
        return String(Math.floor(d.getTime() / 1000));
      case "x":
        return String(d.getTime());
      case "Z":
      case "ZZ": {
        const off = -d.getTimezoneOffset();
        const sign = off >= 0 ? "+" : "-";
        const hh = pad(Math.floor(Math.abs(off) / 60));
        const mm = pad(Math.abs(off) % 60);
        return tok === "Z" ? `${sign}${hh}:${mm}` : `${sign}${hh}${mm}`;
      }
    }
    return tok;
  });
}

const PARSE_TOKEN = /\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|Do|D|HH|H|mm|m|ss|s|dddd|ddd/g;

/**
 * Parse a string written with `format`. Supports numeric year, month, day and time tokens,
 * month and weekday names, and [literals]. Returns null when it does not match exactly.
 */
export function parseDate(text: string, format: string): Date | null {
  const fields: string[] = [];
  let re = "";
  let last = 0;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const m of format.matchAll(PARSE_TOKEN)) {
    re += esc(format.slice(last, m.index));
    last = m.index! + m[0].length;
    if (m[1] !== undefined) {
      re += esc(m[1]);
      continue;
    }
    const tok = m[0];
    const pattern: Record<string, string> = {
      YYYY: "(\\d{4})",
      YY: "(\\d{2})",
      MMMM: `(${MONTHS.join("|")})`,
      MMM: `(${MONTHS.map((x) => x.slice(0, 3)).join("|")})`,
      MM: "(\\d{2})",
      M: "(\\d{1,2})",
      DD: "(\\d{2})",
      Do: "(\\d{1,2})(?:st|nd|rd|th)",
      D: "(\\d{1,2})",
      HH: "(\\d{2})",
      H: "(\\d{1,2})",
      mm: "(\\d{2})",
      m: "(\\d{1,2})",
      ss: "(\\d{2})",
      s: "(\\d{1,2})",
      dddd: `(${DAYS.join("|")})`,
      ddd: `(${DAYS.map((x) => x.slice(0, 3)).join("|")})`,
    };
    re += pattern[tok]!;
    fields.push(tok);
  }
  re += esc(format.slice(last));
  const m = new RegExp(`^${re}$`, "i").exec(text);
  if (!m) return null;
  let y = 1970;
  let mo = 0;
  let day = 1;
  let hh = 0;
  let mi = 0;
  let ss = 0;
  fields.forEach((f, i) => {
    const v = m[i + 1]!;
    switch (f) {
      case "YYYY":
        y = Number(v);
        break;
      case "YY":
        y = 2000 + Number(v);
        break;
      case "MMMM":
      case "MMM":
        mo = MONTHS.findIndex((x) => x.toLowerCase().startsWith(v.toLowerCase()));
        break;
      case "MM":
      case "M":
        mo = Number(v) - 1;
        break;
      case "DD":
      case "Do":
      case "D":
        day = Number(v);
        break;
      case "HH":
      case "H":
        hh = Number(v);
        break;
      case "mm":
      case "m":
        mi = Number(v);
        break;
      case "ss":
      case "s":
        ss = Number(v);
        break;
    }
  });
  const d = new Date(y, mo, day, hh, mi, ss);
  if (d.getMonth() !== mo || d.getDate() !== day) return null;
  return d;
}
