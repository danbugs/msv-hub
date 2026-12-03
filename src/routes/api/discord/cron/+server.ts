/**
 * POST /api/discord/cron
 *
 * Called by QStash daily at 8:30 AM Vancouver time (15:30 UTC, all year).
 * Protected by Authorization: Bearer <CRON_SECRET> — NOT by session auth.
 *
 * Checks if now (UTC) matches the configured PST announcement day+time within
 * a ±15 min window. If so, fires the announcement.
 *
 * Also posts a random motivational message to #general if 48h have passed
 * since the last one.
 *
 * Returns: { ok: boolean, fired: boolean, reason: string }
 */

import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { sendMessage, buildAnnouncementMessage } from '$lib/server/discord';
import { getDiscordConfig, saveDiscordConfig, recordDiscordCronRun } from '$lib/server/store';
import { setRegistrationPublished } from '$lib/server/startgg-admin';
import { gql } from '$lib/server/startgg';
import { isAnnouncementDue, minutesFromRegistrationTime, ANNOUNCEMENT_WINDOW_MINUTES } from '$lib/balrog-schedule';
import { createWaitlistIfCapped } from '$lib/server/waitlist';

function channelId(envKey: string, fallback: string): string {
	return (env as Record<string, string | undefined>)[envKey] ?? fallback;
}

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
			// Auto-open registration before sending announcement
			try {
				const slugMatch = config.eventSlug.match(/tournament\/([^/]+)/);
				if (slugMatch) {
					const tData = await gql<{ tournament: { id: number; numAttendees: number | null } }>(
						'query($slug:String!){tournament(slug:$slug){id numAttendees}}',
						{ slug: slugMatch[1] }
					);
					if (tData?.tournament?.id) {
						// Whoever is registered before the doors open is a TO, not a fast registrant.
						if (typeof tData.tournament.numAttendees === 'number') {
							await saveDiscordConfig({ attendeesAtOpen: tData.tournament.numAttendees });
						}
						const openResult = await setRegistrationPublished(tData.tournament.id, true);
						results.push(openResult.ok ? 'registration opened' : `open reg failed: ${openResult.error}`);
					}
				}
			} catch (e) {
				results.push(`open reg error: ${e instanceof Error ? e.message : String(e)}`);
			}

			const announceChannelId = channelId('DISCORD_CHANNEL_ANNOUNCE', '1066863301885173800');
			const message = buildAnnouncementMessage(
				config.eventSlug,
				config.attendeeCap,
				config.announcementTemplate
			);
			try {
				await sendMessage(announceChannelId, message);
				fired = true;
				results.push('announcement sent');
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				results.push(`announcement failed: ${msg}`);
			}
		} else {
			results.push(`announcement skipped (${wrappedDiff} min from the registration time, window ±${ANNOUNCEMENT_WINDOW_MINUTES})`);
		}
	} else {
		results.push('announcement skipped (no event slug configured)');
	}

	// Safety net for the waitlist. The frequent check is a separate schedule, and if that
	// one is not running when the event fills up, this daily call still catches it.
	if (config.eventSlug && !config.waitlistCreated && !fired) {
		try {
			const eData = await gql<{ event: { numEntrants: number | null } }>(
				'query($slug:String!){event(slug:$slug){numEntrants}}',
				{ slug: config.eventSlug }
			);
			const numEntrants = eData?.event?.numEntrants;
			if (typeof numEntrants === 'number') {
				const waitlist = await createWaitlistIfCapped(config, numEntrants, 'by the daily check');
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
