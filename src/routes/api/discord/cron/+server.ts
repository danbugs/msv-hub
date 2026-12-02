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
import { getDiscordConfig, recordDiscordCronRun } from '$lib/server/store';
import { setRegistrationPublished } from '$lib/server/startgg-admin';
import { gql } from '$lib/server/startgg';

const DAY_MAP: Record<string, number> = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6
};

// Vancouver time. British Columbia stopped changing clocks in 2026 and is UTC-7 all
// year. This is a fixed number on purpose: asking Intl for America/Vancouver gives UTC-8
// in winter on any runtime whose timezone data predates the change (Node 22 does), and
// America/Los_Angeles still falls back. Either way the hub was an hour behind from
// November to March and skipped the announcement as "not time yet".
const PST_OFFSET_HOURS = 7;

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

	const now = new Date();
	const nowUtcMs = now.getTime();

	// Convert current UTC time to PST minutes-of-week.
	const pstMs = nowUtcMs - PST_OFFSET_HOURS * 60 * 60 * 1000;
	const pstDate = new Date(pstMs);
	const pstDayOfWeek = pstDate.getUTCDay(); // 0=Sun
	const pstHour = pstDate.getUTCHours();
	const pstMinute = pstDate.getUTCMinutes();
	const pstTotalMinutes = pstDayOfWeek * 24 * 60 + pstHour * 60 + pstMinute;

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
		const targetDay = DAY_MAP[config.registrationDay] ?? 3;
		const targetMinutes = targetDay * 24 * 60 + config.registrationHour * 60 + config.registrationMinute;

		const diff = Math.abs(pstTotalMinutes - targetMinutes);
		// Handle week wrap (e.g. Sunday midnight edge case).
		const wrappedDiff = Math.min(diff, 7 * 24 * 60 - diff);

		if (wrappedDiff <= 15) {
			// Auto-open registration before sending announcement
			try {
				const slugMatch = config.eventSlug.match(/tournament\/([^/]+)/);
				if (slugMatch) {
					const tData = await gql<{ tournament: { id: number } }>(
						'query($slug:String!){tournament(slug:$slug){id}}',
						{ slug: slugMatch[1] }
					);
					if (tData?.tournament?.id) {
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
			results.push(`announcement skipped (diff=${wrappedDiff}m, window=±15m)`);
		}
	} else {
		results.push('announcement skipped (no event slug configured)');
	}

	// Motivational messages are handled by /api/discord/motivational-cron (separate QStash schedule)

	await recordDiscordCronRun({ at: nowUtcMs, fired, reason: results.join('; ') }).catch(() => {});
	return Response.json({ ok: true, fired, reason: results.join('; ') });
}

// Accept both GET (QStash) and POST (manual/legacy)
export const GET: RequestHandler = async ({ request }) => handleCron(request);
export const POST: RequestHandler = async ({ request }) => handleCron(request);
