/** Time zone helpers built on Intl, no extra dependencies. */

export function isValidTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

function partsInZone(epochMs: number, tz: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(epochMs)).map(x => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

/** Offset of `tz` from UTC at the given instant, in ms. */
function offsetAt(epochMs: number, tz: string): number {
  const p = partsInZone(epochMs, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(epochMs / 1000) * 1000;
}

/**
 * Converts a wall-clock time ("2026-03-29T09:30") in an IANA zone to epoch ms.
 * Times inside a DST gap move forward by the gap; ambiguous times pick the first instant.
 */
export function zonedToUtc(local: string, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local.trim());
  if (!m) throw new Error('Use the format YYYY-MM-DDTHH:MM.');
  if (!isValidTimezone(tz)) throw new Error('Unknown time zone.');
  const [y, mo, d, h, mi, s] = m.slice(1).map(v => Number(v || 0));
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  // Two candidate offsets cover both sides of a DST change.
  const candidates = [...new Set([offsetAt(asUtc - 86_400_000, tz), offsetAt(asUtc + 86_400_000, tz)])]
    .map(off => asUtc - off)
    .filter(t => { const p = partsInZone(t, tz); return p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi; })
    .sort((a, b) => a - b);
  if (candidates.length) return candidates[0];
  return asUtc - offsetAt(asUtc, tz); // DST gap: shift forward
}

/** Formats epoch ms as "YYYY-MM-DDTHH:MM" in a zone, for datetime-local inputs. */
export function utcToZonedInput(epochMs: number, tz: string): string {
  const p = partsInZone(epochMs, tz);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}

export function formatInZone(epochMs: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(epochMs)) + ` (${tz})`;
}

export function listTimezones(): string[] {
  const zones = (Intl as any).supportedValuesOf?.('timeZone') as string[] | undefined;
  return zones?.length ? (zones.includes('UTC') ? zones : ['UTC', ...zones]) : ['UTC'];
}
