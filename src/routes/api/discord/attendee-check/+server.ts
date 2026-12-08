/**
 * GET/POST /api/discord/attendee-check
 *
 * Called on a schedule (every 5 minutes, all week).
 * Protected by Authorization: Bearer <CRON_SECRET>.
 *
 * Two jobs:
 * 1. Polls StartGG for numEntrants. When >= attendeeCap, creates waitlist thread.
 * 2. Detects fastest registrant after public reg opens and posts to Discord forum.
 */

import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import {
	createForumPost, sendMessage, sendMessageWithId, editMessage,
	getLatestForumThread, shortenSlug, truncateTo100
} from '$lib/server/discord';
import {
	getDiscordConfig, saveDiscordConfig, recordAttendeeCheckRun, acquireLock,
	getFastestRegLeaderboard, saveFastestRegLeaderboard, buildLeaderboardText,
	type FastestRegEntry
} from '$lib/server/store';
import { exportAttendees } from '$lib/server/startgg-admin';
import { gql } from '$lib/server/startgg';
import { generateFastestRegMessage } from '$lib/server/ai';
import { publicRegistrants, isAnnouncementDueForFrequentCheck } from '$lib/balrog-schedule';
import { openRegistrationAndAnnounce } from '$lib/server/registration-open';
import { createWaitlistIfCapped } from '$lib/server/waitlist';
import { nudgeStaleSets } from '$lib/server/round-timing-post';

const STARTGG_API = 'https://api.start.gg/gql/alpha';
const FASTEST_REG_FORUM_ID = '1193306596332290088';
const TALK_TO_BALROG = '1317322917129879562';

const ENTRANTS_QUERY = `
query getEventEntrants($slug: String!) {
  event(slug: $slug) {
    numEntrants
  }
}`;

type EntrantResult = { ok: true; count: number } | { ok: false; reason: string };

async function fetchNumEntrants(slug: string): Promise<EntrantResult> {
	const token = env.STARTGG_TOKEN;
	if (!token) return { ok: false, reason: 'STARTGG_TOKEN not set' };

	let res: Response;
	try {
		res = await fetch(STARTGG_API, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${token}`
			},
			body: JSON.stringify({ query: ENTRANTS_QUERY, variables: { slug } })
		});
	} catch (e) {
		return { ok: false, reason: `fetch error: ${e instanceof Error ? e.message : String(e)}` };
	}

	if (!res.ok) {
		const body = await res.text().catch(() => '');
		return { ok: false, reason: `HTTP ${res.status}: ${body.slice(0, 200)}` };
	}

	const json = await res.json();
	if (json.errors) {
		return { ok: false, reason: `GQL errors: ${JSON.stringify(json.errors).slice(0, 300)}` };
	}

	const count = json.data?.event?.numEntrants;
	if (typeof count !== 'number') {
		return { ok: false, reason: `unexpected response: ${JSON.stringify(json.data).slice(0, 300)}` };
	}

	return { ok: true, count };
}

/** Resolve tournament ID from event slug. */
async function resolveTournamentId(eventSlug: string): Promise<number | null> {
	const slugMatch = eventSlug.match(/tournament\/([^/]+)/);
	if (!slugMatch) return null;
	const data = await gql<{ tournament: { id: number } }>(
		'query($slug:String!){tournament(slug:$slug){id}}',
		{ slug: slugMatch[1] }
	);
	return data?.tournament?.id ?? null;
}

/** The attendees who registered once registration opened to the public, earliest first. */
async function findFastestRegistrants(
	tournamentId: number,
	regDay: string,
	attendeesAtOpen?: number | null
): Promise<{ gamerTag: string; discordId: string; registeredAt: string }[]> {
	const attendees = await exportAttendees(tournamentId);
	return publicRegistrants(attendees, regDay, attendeesAtOpen).map((a) => ({
		gamerTag: a.gamerTag,
		discordId: a.discordId,
		registeredAt: a.registeredAt
	}));
}

/** Format a mention: Discord <@id> if valid numeric snowflake, otherwise gamer tag. */
function mention(tag: string, discordId: string): string {
	return discordId && /^\d{17,20}$/.test(discordId) ? `<@${discordId}>` : tag;
}

/**
 * Extract event label like "MSV#135" from event slug.
 * e.g. "tournament/microspacing-vancouver-135/event/..." → "MSV#135"
 */
function extractEventLabel(slug: string): string {
	const micro = slug.match(/microspacing-vancouver-(\d+)/i);
	if (micro) return `MSV#${micro[1]}`;
	const macro = slug.match(/macrospacing-vancouver-(\d+)/i);
	if (macro) return `Macro#${macro[1]}`;
	return shortenSlug(slug);
}

/**
 * Post fastest registrant: AI-generated reply + update leaderboard.
 */
async function postFastestRegistrant(
	config: { eventSlug: string; registrationDay: string; registrationHour: number; registrationMinute: number },
	registrants: { gamerTag: string; discordId: string; registeredAt: string }[]
): Promise<string> {
	const winner = registrants[0];
	const runnersUp = registrants.slice(1, 4);
	const eventLabel = extractEventLabel(config.eventSlug);
	const eventShort = shortenSlug(config.eventSlug);
	const guildId = env.DISCORD_GUILD_ID ?? '';

	if (!guildId) return 'DISCORD_GUILD_ID not set, skipped';

	// Only ping the winner; runners-up just use gamer tags
	const runnerTags = runnersUp.map((r) => r.gamerTag);

	let funMessage: string;
	try {
		funMessage = await generateFastestRegMessage(winner.gamerTag, eventLabel, runnerTags, winner.discordId);
	} catch (aiErr) {
		console.error(`[attendee-check] AI message generation failed: ${aiErr}`);
		const winnerMention = mention(winner.gamerTag, winner.discordId);
		funMessage = `${winnerMention} wins fastest registrant for ${eventLabel}!\n\nTop 3 after: ${runnerTags.join(', ')}`;
	}

	const newEntry: FastestRegEntry = {
		eventLabel,
		winnerTag: winner.gamerTag,
		winnerDiscordId: winner.discordId,
		runnersUp: runnersUp.map((r) => ({ tag: r.gamerTag, discordId: r.discordId }))
	};

	const { getMessages: fetchMessages } = await import('$lib/server/discord');
	const { parseLeaderboardEntries } = await import('$lib/server/store');

	let lb = await getFastestRegLeaderboard();
	let threadId = lb?.threadId ?? '';
	let leaderboardMessageId = lb?.leaderboardMessageId ?? '';

	// Try to read the thread; if it fails, find the latest active one
	let threadMsgs: Awaited<ReturnType<typeof fetchMessages>> = [];
	if (threadId) {
		try { threadMsgs = await fetchMessages(threadId, 50); } catch { threadId = ''; leaderboardMessageId = ''; }
	}
	if (!threadId) {
		const latestThread = await getLatestForumThread(guildId, FASTEST_REG_FORUM_ID);
		if (latestThread) {
			threadId = latestThread.id;
			leaderboardMessageId = '';
			try { threadMsgs = await fetchMessages(threadId, 50); } catch { threadId = ''; }
		}
	}

	let result: string;

	if (threadId) {

		// Primary: Balrog's own leaderboard message (has all entries including Balrog's additions)
		// Fallback: the OP (human-maintained, only has original entries)
		let existingEntries: FastestRegEntry[] = [];

		if (leaderboardMessageId) {
			const balrogMsg = threadMsgs.find((m) => m.id === leaderboardMessageId);
			if (balrogMsg) {
				existingEntries = parseLeaderboardEntries(balrogMsg.content);
			}
		}
		if (existingEntries.length === 0) {
			const op = threadMsgs.length > 0
				? threadMsgs.reduce((oldest, m) => BigInt(m.id) < BigInt(oldest.id) ? m : oldest)
				: null;
			existingEntries = op ? parseLeaderboardEntries(op.content) : [];
		}

		const allEntries = [...existingEntries];
		if (!allEntries.some((e) => e.eventLabel === newEntry.eventLabel)) {
			allEntries.push(newEntry);
		}
		const leaderboardText = buildLeaderboardText(allEntries);

		let edited = false;
		if (leaderboardMessageId) {
			try { await editMessage(threadId, leaderboardMessageId, leaderboardText); edited = true; } catch { /* stale */ }
		}
		if (!edited) {
			const newMsgId = await sendMessageWithId(threadId, leaderboardText);
			leaderboardMessageId = newMsgId;
		}

		await sendMessage(threadId, funMessage);
		await saveFastestRegLeaderboard({
			entries: allEntries, threadId, leaderboardMessageId,
			seasonNumber: lb?.seasonNumber, updatedAt: Date.now()
		});
		result = `posted to thread, ${edited ? 'edited' : 'new'} leaderboard (${eventLabel})`;
	} else {
		const entries = [newEntry];
		const leaderboardText = buildLeaderboardText(entries);
		const prevLb = await getFastestRegLeaderboard();
		const seasonNumber = (prevLb?.seasonNumber ?? 0) + 1;
		const threadName = truncateTo100(`Fastest Registrant — Season ${seasonNumber}`);
		const thread = await createForumPost(FASTEST_REG_FORUM_ID, threadName, leaderboardText);
		await sendMessage(thread.id, funMessage);
		const msgs = await fetchMessages(thread.id, 1);
		await saveFastestRegLeaderboard({
			entries, threadId: thread.id,
			leaderboardMessageId: msgs[0]?.id ?? '', seasonNumber, updatedAt: Date.now()
		});
		result = `created new forum thread (${eventLabel})`;
	}

	return result;
}

async function handleAttendeeCheck(request: Request) {
	const cronSecret = env.CRON_SECRET;
	if (!cronSecret) {
		return Response.json({ ok: false, fired: false, reason: 'CRON_SECRET not configured' }, { status: 500 });
	}

	const authHeader = request.headers.get('Authorization') ?? '';
	if (authHeader !== `Bearer ${cronSecret}`) {
		return Response.json({ ok: false, fired: false, reason: 'Unauthorized' }, { status: 401 });
	}

	let config = await getDiscordConfig();
	const startedAt = Date.now();
	const results: string[] = [];
	let fired = false;
	// Every call is logged, so the dashboard can show when the scheduler last knocked
	// and what the hub did about it.
	const logRun = (fired: boolean, entrants: number | null, reason: string) =>
		recordAttendeeCheckRun({ at: startedAt, fired, entrants, reason }).catch(() => {});

	if (!config.eventSlug) {
		await logRun(false, null, 'no event slug configured');
		return Response.json({ ok: true, fired: false, entrants: 0, reason: 'no event slug configured' });
	}

	if (config.paused) {
		await logRun(false, null, 'bot is paused');
		return Response.json({ ok: true, fired: false, entrants: 0, reason: 'bot is paused' });
	}

	// On a tournament night this same call is what notices a set that was called a
	// while ago and still has no result.
	const nudge = await nudgeStaleSets(startedAt);
	if (nudge) { results.push(nudge); fired = true; }

	// This check knocks every few minutes all week, so it can also open registration if the
	// weekly schedule aimed at the registration time has not done it.
	if (
		isAnnouncementDueForFrequentCheck(startedAt, config) &&
		(config.announcedEventSlug !== config.eventSlug || config.registrationOpenedEventSlug !== config.eventSlug)
	) {
		// Not a reason to skip the rest: if opening only half-worked, people may already be
		// registering, and the waitlist check below still has to run.
		const opened = await openRegistrationAndAnnounce();
		results.push(opened.summary);
		if (opened.posted) fired = true;
		config = await getDiscordConfig();
	}

	// Nothing left to do for this event: answer without bothering StartGG. This is what
	// makes it cheap to have the scheduler call all week instead of only on Wednesdays.
	if (config.waitlistCreated && config.fastestRegPosted) {
		results.push('nothing left to do for this event');
		await logRun(fired, null, results.join('; '));
		return Response.json({ ok: true, fired, entrants: 0, reason: results.join('; ') });
	}

	const entrantResult = await fetchNumEntrants(config.eventSlug);
	if (!entrantResult.ok) {
		await logRun(fired, null, [...results, `entrant count failed: ${entrantResult.reason}`].join('; '));
		// At most one of these an hour: the check now runs every few minutes all week, and a
		// StartGG outage would otherwise fill the channel.
		if (await acquireLock('lock:attendee-check-alert', 3600)) {
			await sendMessage(
				TALK_TO_BALROG,
				`⚠️ Attendee check failed for \`${config.eventSlug}\`: ${entrantResult.reason}`
			).catch(() => {});
		}
		return Response.json(
			{ ok: false, fired, reason: [...results, `entrant count failed: ${entrantResult.reason}`].join('; ') },
			{ status: 502 }
		);
	}
	const numEntrants = entrantResult.count;

	// --- Fastest registrant check ---
	// Trigger once we have 4+ entrants and haven't posted yet. Not before the hub knows
	// registration has opened for this event: until then the only people registered are
	// TOs, and one of them would be named fastest (and the export fetched on every call).
	const registrationHasOpened =
		config.registrationOpenedEventSlug === config.eventSlug ||
		config.attendeesAtOpenFor === config.eventSlug ||
		config.announcedEventSlug === config.eventSlug;
	if (!config.fastestRegPosted && !registrationHasOpened) {
		results.push('fastest reg: waiting for registration to open');
	} else if (!config.fastestRegPosted && numEntrants >= 4) {
		try {
			const tournamentId = await resolveTournamentId(config.eventSlug);
			if (tournamentId) {
				const sorted = await findFastestRegistrants(
					tournamentId, config.registrationDay,
					config.attendeesAtOpenFor === config.eventSlug ? config.attendeesAtOpen : null
				);

				if (sorted.length >= 4) {
					const result = await postFastestRegistrant(config, sorted);
					await saveDiscordConfig({ fastestRegPosted: true });
					fired = true;
					results.push(`fastest reg: ${result}`);
				} else {
					results.push(`fastest reg: only ${sorted.length} public registrants (need 4, pri-reg filtered out)`);
				}
			} else {
				results.push('fastest reg: could not resolve tournament ID');
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			results.push(`fastest reg error: ${msg}`);
		}
	} else if (config.fastestRegPosted) {
		results.push('fastest reg: already posted');
	} else {
		results.push(`fastest reg: waiting for 4+ entrants (have ${numEntrants})`);
	}

	// --- Waitlist check ---
	try {
		const waitlist = await createWaitlistIfCapped(config, numEntrants);
		if (waitlist.created) fired = true;
		results.push(waitlist.summary);
	} catch (e) {
		// Say so where a TO will see it: a silent failure here is a full event with no waitlist.
		const msg = e instanceof Error ? e.message : String(e);
		results.push(`waitlist error: ${msg}`);
		// It is retried on every call, so say it once an hour, not every five minutes.
		if (await acquireLock('lock:waitlist-alert', 3600).catch(() => false)) {
			await sendMessage(
				TALK_TO_BALROG,
				`⚠️ Could not create the waitlist for \`${config.eventSlug}\` (${numEntrants}/${config.attendeeCap}): ${msg}. ` +
				`I'll keep trying; "Create Now" on the dashboard does it by hand.`
			).catch(() => {});
		}
	}

	await logRun(fired, numEntrants, results.join('; '));
	return Response.json({ ok: true, fired, entrants: numEntrants, reason: results.join('; ') });
}

// Accept both GET (QStash) and POST (manual/legacy)
export const GET: RequestHandler = async ({ request }) => handleAttendeeCheck(request);
export const POST: RequestHandler = async ({ request }) => handleAttendeeCheck(request);
