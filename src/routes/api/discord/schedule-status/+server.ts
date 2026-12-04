/**
 * GET /api/discord/schedule-status
 *
 * What Balrog's two scheduled jobs have been doing, for the dashboard: when the scheduler
 * last called each one, what the hub decided, and what it will decide at the next
 * registration time. Read-only.
 */
import type { RequestHandler } from './$types';
import { getDiscordConfig, getDiscordCronRuns, getAttendeeCheckRuns } from '$lib/server/store';
import { isAnnouncementDue, nextRegistrationTime } from '$lib/balrog-schedule';

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const [config, cronRuns, checkRuns] = await Promise.all([
		getDiscordConfig(), getDiscordCronRuns(), getAttendeeCheckRuns()
	]);
	const now = Date.now();
	const nextAt = nextRegistrationTime(now, config);

	// What stands in the way of a post at the next registration time, if anything. The
	// time itself always matches (it is computed from the same config), so the real
	// questions are whether Balrog is on, whether an event is set, and whether this
	// event has already had its announcement: until a new event replaces it, it will not get another.
	const alreadyDone =
		!!config.eventSlug &&
		config.announcedEventSlug === config.eventSlug &&
		config.registrationOpenedEventSlug === config.eventSlug;
	const blockedBy = config.paused
		? 'Balrog is paused'
		: !config.eventSlug
			? 'no event is set'
			: alreadyDone
				? 'the current event already had its announcement; a new event has to be created first'
				: null;
	const hourAgo = now - 3600_000;

	return Response.json({
		now,
		announcement: {
			nextAt,
			// Sanity check on the rule itself, with the same function the jobs use.
			willPost: blockedBy === null && isAnnouncementDue(nextAt, config),
			// Sent by hand already: at the registration time the hub only opens registration.
			onlyOpens: blockedBy === null && config.announcedEventSlug === config.eventSlug,
			blockedBy,
			eventSlug: config.eventSlug,
			lastCall: cronRuns[0] ?? null,
			lastPost: cronRuns.find((r) => r.fired) ?? null,
			recent: cronRuns.slice(0, 8)
		},
		waitlist: {
			created: config.waitlistCreated,
			lastCall: checkRuns[0] ?? null,
			// The log keeps the last 100 calls (about eight hours at one every five minutes),
			// so an hour is the longest span it can always answer for.
			callsLastHour: checkRuns.filter((r) => r.at >= hourAgo).length,
			recent: checkRuns.slice(0, 8)
		}
	});
};
