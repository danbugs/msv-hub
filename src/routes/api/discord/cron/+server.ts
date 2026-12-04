/**
 * POST /api/discord/cron
 *
 * Called by QStash once a week at the registration time (Wednesdays 8:30 AM Vancouver
 * time, 15:30 UTC all year).
 * Protected by Authorization: Bearer <CRON_SECRET> — NOT by session auth.
 *
 * If the call lands within 15 minutes of the configured announcement day and time
 * (Vancouver time), it opens registration and posts the announcement. Any other call
 * only checks whether a full event still needs its waitlist.
 *
 * Also posts a random motivational message to #general if 48h have passed
 * since the last one.
 *
 * Returns: { ok: boolean, fired: boolean, reason: string }
 */

import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { getDiscordConfig, recordDiscordCronRun } from '$lib/server/store';
import { gql } from '$lib/server/startgg';
import { isAnnouncementDue, minutesFromRegistrationTime, ANNOUNCEMENT_WINDOW_MINUTES } from '$lib/balrog-schedule';
import { createWaitlistIfCapped } from '$lib/server/waitlist';
import { openRegistrationAndAnnounce } from '$lib/server/registration-open';

async function handleCron(request: Request) {
	const cronSecret = env.CRON_SECRET;
	if (!cronSecret) {
		return Response.json({ ok: false, fired: false, reason: 'CRON_SECRET not configured' }, { status: 500 });
	}

	const authHeader = request.headers.get('Authorization') ?? '';
	if (authHeader !== `Bearer ${cronSecret}`) {
		return Response.json({ ok: false, fired: false, reason: 'Unauthorized' }, { status: 401 });
	}

	const nowUtcMs = Date.now();

	const config = await getDiscordConfig();

	// Respect the pause flag — skip all Discord actions when paused.
	if (config.paused) {
		await recordDiscordCronRun({ at: nowUtcMs, fired: false, reason: 'bot is paused' }).catch(() => {});
		return Response.json({ ok: true, fired: false, reason: 'bot is paused' });
	}

	const results: string[] = [];
	let fired = false;

	// --- Announcement check ---
	if (config.eventSlug) {
		const wrappedDiff = minutesFromRegistrationTime(nowUtcMs, config);

		if (isAnnouncementDue(nowUtcMs, config)) {
			const opened = await openRegistrationAndAnnounce();
			if (opened.posted) fired = true;
			results.push(opened.summary);
		} else {
			results.push(`announcement skipped (${wrappedDiff} min from the registration time, window ±${ANNOUNCEMENT_WINDOW_MINUTES})`);
		}
	} else {
		results.push('announcement skipped (no event slug configured)');
	}

	// Safety net for the waitlist. The frequent check is a separate schedule, and if that
	// one is not running when the event fills up, this call still catches it.
	if (config.eventSlug && !config.waitlistCreated && !fired) {
		try {
			const eData = await gql<{ event: { numEntrants: number | null } }>(
				'query($slug:String!){event(slug:$slug){numEntrants}}',
				{ slug: config.eventSlug }
			);
			const numEntrants = eData?.event?.numEntrants;
			if (typeof numEntrants === 'number') {
				const waitlist = await createWaitlistIfCapped(config, numEntrants, 'by the registration job');
				results.push(waitlist.summary);
			}
		} catch (e) {
			results.push(`waitlist check error: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	// Motivational messages are handled by /api/discord/motivational-cron (separate QStash schedule)

	await recordDiscordCronRun({ at: nowUtcMs, fired, reason: results.join('; ') }).catch(() => {});
	return Response.json({ ok: true, fired, reason: results.join('; ') });
}

// Accept both GET (QStash) and POST (manual/legacy)
export const GET: RequestHandler = async ({ request }) => handleCron(request);
export const POST: RequestHandler = async ({ request }) => handleCron(request);
