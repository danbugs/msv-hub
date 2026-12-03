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

	return Response.json({
		now,
		announcement: {
			nextAt,
			// The same function the scheduled job uses, asked about the next registration time.
			willPost: !config.paused && !!config.eventSlug && isAnnouncementDue(nextAt, config),
			blockedBy: config.paused ? 'Balrog is paused' : !config.eventSlug ? 'no event is set' : null,
			lastCall: cronRuns[0] ?? null,
			lastPost: cronRuns.find((r) => r.fired) ?? null,
			recent: cronRuns.slice(0, 8)
		},
		waitlist: {
			created: config.waitlistCreated,
			lastCall: checkRuns[0] ?? null,
			callsLast24h: checkRuns.filter((r) => now - r.at < 24 * 3600_000).length,
			// The log holds the last 100 calls; older than that is not known.
			oldestLogged: checkRuns.at(-1)?.at ?? null,
			recent: checkRuns.slice(0, 8)
		}
	});
};
