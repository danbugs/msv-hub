/**
 * When Balrog acts, as plain functions of the clock and the config.
 *
 * The scheduler (QStash) only knocks; the hub decides. Both of the failures this file
 * exists for were the hub deciding wrongly without anyone being able to see it, so the
 * decisions live here where they can be tested and shown on the dashboard.
 */
import { VANCOUVER_UTC_OFFSET_HOURS } from '$lib/vancouver-time';

const DAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const WEEK_MINUTES = 7 * 24 * 60;

/** How far either side of the configured time a scheduler call still counts. */
export const ANNOUNCEMENT_WINDOW_MINUTES = 15;

export interface RegistrationTime {
	registrationDay: string;
	registrationHour: number;
	registrationMinute: number;
}

/** Minutes between `nowMs` and the nearest configured registration time, in Vancouver time. */
export function minutesFromRegistrationTime(nowMs: number, config: RegistrationTime): number {
	const local = new Date(nowMs - VANCOUVER_UTC_OFFSET_HOURS * 3600_000);
	const nowMinutes = local.getUTCDay() * 1440 + local.getUTCHours() * 60 + local.getUTCMinutes();
	const target = (DAY_INDEX[config.registrationDay] ?? 3) * 1440 + config.registrationHour * 60 + config.registrationMinute;
	const diff = Math.abs(nowMinutes - target);
	return Math.min(diff, WEEK_MINUTES - diff);
}

/**
 * Minutes since the nearest configured registration time: negative before it, positive
 * after, always within half a week either way.
 */
export function minutesAfterRegistrationTime(nowMs: number, config: RegistrationTime): number {
	const local = new Date(nowMs - VANCOUVER_UTC_OFFSET_HOURS * 3600_000);
	const nowMinutes = local.getUTCDay() * 1440 + local.getUTCHours() * 60 + local.getUTCMinutes();
	const target = (DAY_INDEX[config.registrationDay] ?? 3) * 1440 + config.registrationHour * 60 + config.registrationMinute;
	let after = (nowMinutes - target) % WEEK_MINUTES;
	if (after > WEEK_MINUTES / 2) after -= WEEK_MINUTES;
	if (after <= -WEEK_MINUTES / 2) after += WEEK_MINUTES;
	return after;
}

/** How long after the registration time the frequent check may still post the announcement. */
export const ANNOUNCEMENT_CATCH_UP_MINUTES = 20;

/**
 * For a caller that knocks every few minutes all week: due from the registration time
 * itself until a little after, never before. (The weekly schedule is aimed at the time
 * and gets the wider two-sided window; this one would otherwise post up to 15 min early.)
 */
export function isAnnouncementDueForFrequentCheck(nowMs: number, config: RegistrationTime): boolean {
	const after = minutesAfterRegistrationTime(nowMs, config);
	return after >= 0 && after <= ANNOUNCEMENT_CATCH_UP_MINUTES;
}

/** Whether a scheduler call arriving at `nowMs` opens registration and posts the announcement. */
export function isAnnouncementDue(nowMs: number, config: RegistrationTime): boolean {
	return minutesFromRegistrationTime(nowMs, config) <= ANNOUNCEMENT_WINDOW_MINUTES;
}

/** The next configured registration time strictly after `nowMs`, as a UTC instant. */
export function nextRegistrationTime(nowMs: number, config: RegistrationTime): number {
	const local = new Date(nowMs - VANCOUVER_UTC_OFFSET_HOURS * 3600_000);
	const targetDay = DAY_INDEX[config.registrationDay] ?? 3;
	for (let ahead = 0; ahead <= 7; ahead++) {
		const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + ahead));
		if (day.getUTCDay() !== targetDay) continue;
		const at = Date.UTC(
			day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(),
			config.registrationHour + VANCOUVER_UTC_OFFSET_HOURS, config.registrationMinute
		);
		if (at > nowMs) return at;
	}
	return nowMs; // unreachable: one of the next eight days is the configured weekday
}

export interface ExportedAttendee { gamerTag: string; discordId: string; registeredAt: string }

/** Day of the week in a StartGG export timestamp like "December 2 2026 8:31 am", or null. */
function exportedWeekday(raw: string): number | null {
	if (!raw) return null;
	const withComma = raw.replace(/^(\w+ \d{1,2}) (\d{4})/, '$1, $2');
	let ts = new Date(withComma);
	if (isNaN(ts.getTime())) ts = new Date(raw);
	return isNaN(ts.getTime()) ? null : ts.getDay();
}

/**
 * The attendees who registered once registration opened to the public, earliest first.
 *
 * The export is already in registration order. What has to be left out is everyone
 * registered before the public could (the TOs, added when the event is created).
 *
 * This used to compare each row's clock time with the configured opening time. StartGG
 * prints those times an hour behind Vancouver from November to March, so everyone who
 * registered in the first hour looked early and was thrown out, and the "fastest
 * registrant" was whoever happened to register an hour in. No clock time is read here:
 *  - if the hub counted the attendees when it opened registration, skip that many;
 *  - otherwise keep the rows dated on the registration day, whatever the hour.
 */
export function publicRegistrants<T extends ExportedAttendee>(
	attendees: T[],
	registrationDay: string,
	attendeesAtOpen?: number | null
): T[] {
	if (typeof attendeesAtOpen === 'number' && attendeesAtOpen >= 0 && attendeesAtOpen <= attendees.length) {
		return attendees.slice(attendeesAtOpen);
	}
	const targetDay = DAY_INDEX[registrationDay] ?? 3;
	return attendees.filter((a) => exportedWeekday(a.registeredAt) === targetDay);
}
