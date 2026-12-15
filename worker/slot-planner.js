// Select a predictable slot without inventing availability when the schedule is incomplete.
export function selectAvailableSlot({ now, earliest, latest, occupied, intervalMinutes = 60, hours = [12, 15, 18, 21] }) {
  const start = Date.parse(earliest);
  const end = Date.parse(latest);
  if (!Number.isFinite(now) || !Number.isFinite(start) || !Number.isFinite(end) || start > end ||
      !Array.isArray(occupied) || !Number.isFinite(intervalMinutes) || intervalMinutes < 0 ||
      !Array.isArray(hours) || !hours.length || hours.some(hour => !Number.isInteger(hour) || hour < 0 || hour > 23)) {
    throw new Error('Invalid scheduling constraints');
  }
  const busy = occupied.map(value => Date.parse(value));
  if (busy.some(value => !Number.isFinite(value))) throw new Error('Incomplete schedule');
  const jstOffset = 9 * 60 * 60 * 1000;
  const day = 24 * 60 * 60 * 1000;
  const firstDay = Math.floor((Math.max(now + 5 * 60_000, start) + jstOffset) / day) * day - jstOffset;
  // Bound work even when an invalid or unexpectedly large range is supplied.
  if (end - firstDay > 366 * day) throw new Error('Scheduling range too large');
  for (let date = firstDay; date <= end; date += day) {
    for (const hour of [...new Set(hours)].sort((a, b) => a - b)) {
      const candidate = date + hour * 60 * 60_000;
      if (candidate < start || candidate > end || candidate <= now + 5 * 60_000) continue;
      if (busy.every(value => Math.abs(value - candidate) >= intervalMinutes * 60_000)) {
        return new Date(candidate).toISOString();
      }
    }
  }
  return null;
}
