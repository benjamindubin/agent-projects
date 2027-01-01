// The day of a decision and its exact time.

const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/i;

/**
 * Parses a validated ISO-8601 UTC/offset timestamp into `{ utcSec, frac }` with exact arbitrary-precision
 * fractional digits (trailing zeros stripped), or returns `null` if missing, invalid, or lacking an explicit offset.
 * @param {string | null | undefined} value
 * @returns {{ utcSec: bigint, frac: string } | null}
 */
export function parseValidatedInstant(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const m = ISO_INSTANT_RE.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7] ?? "";
  const tzSign = m[9];
  const tzHour = m[10] ? Number(m[10]) : 0;
  const tzMin = m[11] ? Number(m[11]) : 0;

  if (hour > 23 || minute > 59 || second > 59 || tzHour > 23 || tzMin > 59) return null;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }

  let utcSec = BigInt(Math.trunc(check.getTime() / 1000));
  if (tzSign) {
    const offsetSec = BigInt((tzHour * 60 + tzMin) * 60);
    utcSec = tzSign === "+" ? utcSec - offsetSec : utcSec + offsetSec;
  }
  let end = fracRaw.length;
  while (end > 0 && fracRaw.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  const frac = end === fracRaw.length ? fracRaw : fracRaw.slice(0, end);
  return { utcSec, frac };
}

/**
 * Compares two validated arbitrary-precision instants (`< 0` if `a < b`, `> 0` if `a > b`, `0` if equal).
 * @param {{ utcSec: bigint, frac: string }} a
 * @param {{ utcSec: bigint, frac: string }} b
 * @returns {number}
 */
export function compareValidatedInstants(a, b) {
  if (a.utcSec !== b.utcSec) return a.utcSec > b.utcSec ? 1 : -1;
  if (a.frac === b.frac) return 0;
  return a.frac > b.frac ? 1 : -1;
}

/** The day of a moment on this computer. @param {Date} at */
export const dayHere = (at) =>
  [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((part) => String(part).padStart(2, "0")).join("-");

/**
 * The day of a decision. A program that files answers may write the day in world time (UTC), which can be the next day
 * while it is still evening for the person. So when the written date is the UTC day of the exact time, the day is the one
 * it was on this computer. Any other written date stands, because somebody chose it.
 * @param {string | null} written
 * @param {string | null} time
 * @returns {string | null}
 */
export function dayOfDecision(written, time) {
  const moment = parseValidatedInstant(time);
  if (moment === null) return written;
  const at = new Date(Number(moment.utcSec) * 1000);
  if (written !== null && written !== at.toISOString().slice(0, 10)) return written;
  return dayHere(at);
}

/** The time zone that these days are of. */
export const timeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;
