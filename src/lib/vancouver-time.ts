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

/**
 * Unix seconds for a clock time as StartGG will show it on a Vancouver tournament.
 *
 * Not the same as real Vancouver time. StartGG still prints Vancouver events with the old
 * rules (it labels a December evening "PST", UTC-8), so an event meant to read "6:00 PM"
 * on its page has to be stored an hour later in winter than 6 PM really is. Los Angeles
 * still follows those old rules, which is why it is the zone asked for here, and on any
 * version of the timezone data. Storing the real UTC-7 time makes StartGG show 5:00 PM.
 *
 * If StartGG ever catches up, its pages will start showing these events an hour late
 * and this should become `vancouverToUnix`.
 */
export function startggDisplayTimeToUnix(year: number, month: number, day: number, hour: number, minute = 0): number {
	const asUtc = Date.UTC(year, month - 1, day, hour, minute);
	// The offset depends on the instant, and the instant depends on the offset. Guess from
	// the wall-clock time read as UTC, then ask again at the instant that guess gives: on
	// the two Sundays a year when the old rules change the clock, the first answer is the
	// offset from before the change for a time that falls after it.
	const firstGuess = asUtc - oldRulesOffsetHours(asUtc) * 3600_000;
	return Math.floor((asUtc - oldRulesOffsetHours(firstGuess) * 3600_000) / 1000);
}

const OLD_RULES = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', timeZoneName: 'shortOffset' });

/** UTC offset in hours (negative) under the pre-2026 Vancouver rules, at a given instant. */
function oldRulesOffsetHours(atMs: number): number {
	const part = OLD_RULES.formatToParts(new Date(atMs))
		.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT-8';
	return Number(part.match(/GMT([+-]\d+)/)?.[1] ?? -8);
}
