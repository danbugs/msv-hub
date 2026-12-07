/**
 * Posting "this round is done" to #talk-to-balrog, once per round.
 *
 * Results are reported from several dashboards at once and a result can be corrected
 * later, so "once" is kept by an atomic claim in Redis and not by anything in the
 * tournament state. Nothing here may get in the way of a result being saved: every
 * failure is swallowed.
 */
import { sendMessage } from '$lib/server/discord';
import { acquireLock } from '$lib/server/store';
import { formatRoundFinish, type RoundFinish } from '$lib/round-timing';
import type { TournamentState } from '$lib/types/tournament';

const TALK_TO_BALROG = '1317322917129879562';
const CLAIM_TTL_SECONDS = 3 * 24 * 3600;

export async function postRoundFinish(tournament: TournamentState, finish: RoundFinish | null): Promise<void> {
	if (!finish) return;
	try {
		if (!(await acquireLock(`round-timing:${tournament.slug}:${finish.key}`, CLAIM_TTL_SECONDS))) return;
		await sendMessage(TALK_TO_BALROG, formatRoundFinish(finish, tournament.phaseTimestamps?.swissStartedAt));
	} catch (e) {
		console.error('[round-timing] could not post:', e);
	}
}
