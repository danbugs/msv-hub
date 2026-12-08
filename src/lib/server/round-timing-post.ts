/**
 * Posting "this round is done" to #talk-to-balrog, once per round.
 *
 * Results are reported from several dashboards at once and a result can be corrected
 * later, so "once" is kept by an atomic claim in Redis and not by anything in the
 * tournament state. Nothing here may get in the way of a result being saved: every
 * failure is swallowed, and a slow Discord is given up on.
 */
import { sendMessage } from '$lib/server/discord';
import { getClaimed, claimOnce, unclaim, getActiveTournament } from '$lib/server/store';
import { formatRoundFinish, formatStaleSets, staleCalledSets, type RoundFinish } from '$lib/round-timing';
import type { TournamentState } from '$lib/types/tournament';

const TALK_TO_BALROG = '1317322917129879562';
const CLAIM_TTL_SECONDS = 3 * 24 * 3600;
const DISCORD_PATIENCE_MS = 3000;

/** `find` works out which rounds are finished; it runs inside the same guard as the posts. */
export async function postRoundFinishes(tournament: TournamentState, find: () => RoundFinish[]): Promise<void> {
	try {
		const finishes = find();
		if (finishes.length === 0) return;
		const setKey = `round-timing:${tournament.slug}`;
		// One read tells which rounds were already announced; usually that is all of them.
		const announced = await getClaimed(setKey);
		for (const finish of finishes) {
			if (announced.has(finish.key)) continue;
			if (!(await claimOnce(setKey, finish.key, CLAIM_TTL_SECONDS))) continue;
			const outcome = await Promise.race([
				sendMessage(TALK_TO_BALROG, formatRoundFinish(finish, tournament.phaseTimestamps?.swissStartedAt)).then(() => 'sent' as const, () => 'refused' as const),
				new Promise<'slow'>((resolve) => setTimeout(() => resolve('slow'), DISCORD_PATIENCE_MS))
			]);
			if (outcome === 'sent') continue;
			// Discord said no: give the claim back so a later result tries this round again.
			// Discord is slow: the post may still land, so keep the claim (no duplicate) and accept
			// that it may not. Either way stop here: one bad post must cost a report a few seconds
			// at most, not a few seconds for every round still waiting.
			if (outcome === 'refused') await unclaim(setKey, finish.key).catch(() => {});
			break;
		}
	} catch (e) {
		console.error('[round-timing] could not post:', e);
	}
}

/**
 * Nudge the TOs about bracket sets that were called a while ago and still have no
 * result. Called from the scheduled check that runs every few minutes, so a nudge
 * arrives within five minutes of a set crossing the line. Each call to a station is
 * nudged about once. Returns a short note for the scheduler log.
 */
export async function nudgeStaleSets(now = Date.now()): Promise<string | null> {
	try {
		const tournament = await getActiveTournament();
		if (!tournament) return null;
		const stale = staleCalledSets(tournament, now);
		if (stale.length === 0) return null;
		const setKey = `stale-sets:${tournament.slug}`;
		const nudged = await getClaimed(setKey);
		const fresh = [];
		for (const s of stale) {
			if (nudged.has(s.key)) continue;
			if (await claimOnce(setKey, s.key, CLAIM_TTL_SECONDS)) fresh.push(s);
		}
		if (fresh.length === 0) return null;
		const outcome = await Promise.race([
			sendMessage(TALK_TO_BALROG, formatStaleSets(fresh)).then(() => 'sent' as const, () => 'refused' as const),
			new Promise<'slow'>((resolve) => setTimeout(() => resolve('slow'), DISCORD_PATIENCE_MS))
		]);
		// Refused: give the claims back so the next check says it. Slow: it may still land.
		if (outcome === 'refused') for (const s of fresh) await unclaim(setKey, s.key).catch(() => {});
		return outcome === 'sent' ? `nudged about ${fresh.length} set${fresh.length === 1 ? '' : 's'} with no result` : null;
	} catch (e) {
		console.error('[stale-sets] could not nudge:', e);
		return null;
	}
}
