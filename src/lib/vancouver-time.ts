/**
 * Vancouver's clock.
 *
 * British Columbia stopped changing clocks in 2026 and is UTC-7 all year. This is a
 * fixed number on purpose: asking Intl for America/Vancouver still gives UTC-8 in winter
 * on any runtime whose timezone data predates the change (Node 22 does), and
 * America/Los_Angeles still falls back every November. Either one puts the hub an hour
 * behind Vancouver from November to March.
 */
export const VANCOUVER_UTC_OFFSET_HOURS = 7;

/** A Date whose UTC fields read as Vancouver wall-clock time for the given instant. */
export function vancouverWallClock(at: Date = new Date()): Date {
	return new Date(at.getTime() - VANCOUVER_UTC_OFFSET_HOURS * 3600_000);
}

/** Unix seconds for a Vancouver wall-clock time. `month` is 1-12. */
export function vancouverToUnix(year: number, month: number, day: number, hour: number, minute = 0): number {
	return Math.floor(Date.UTC(year, month - 1, day, hour + VANCOUVER_UTC_OFFSET_HOURS, minute) / 1000);
}
