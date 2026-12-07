/**
 * Posting "this round is done" to #talk-to-balrog, once per round.
 *
 * Results are reported from several dashboards at once and a result can be corrected
 * later, so "once" is kept by an atomic claim in Redis and not by anything in the
 * tournament state. Nothing here may get in the way of a result being saved: every
 * failure is swallowed, and a slow Discord is given up on.
 */
import { sendMessage } from '$lib/server/discord';
import { getClaimed, claimOnce, unclaim } from '$lib/server/store';
import { formatRoundFinish, type RoundFinish } from '$lib/round-timing';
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
			const sent = await Promise.race([
				sendMessage(TALK_TO_BALROG, formatRoundFinish(finish, tournament.phaseTimestamps?.swissStartedAt)).then(() => true, () => false),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), DISCORD_PATIENCE_MS))
			]);
			// Not sent: give the claim back so the next result tries again.
			if (!sent) await unclaim(setKey, finish.key).catch(() => {});
		}
	} catch (e) {
		console.error('[round-timing] could not post:', e);
	}
}
