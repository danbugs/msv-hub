/**
 * Tell the TOs in #talk-to-balrog when someone presses a button that can undo work:
 * syncs from StartGG, re-pushes, resets, deletes and undos. Several TOs run the night,
 * so the one who did not press it still finds out, and knows the Undo button is there.
 *
 * Best effort: the action must go ahead whatever Discord does, and a slow Discord is
 * given up on after a few seconds.
 */
import { sendMessagePingingUsers } from '$lib/server/discord';

const TALK_TO_BALROG = '1317322917129879562';
const DISCORD_PATIENCE_MS = 3000;

/** The first part of an email, which is how TOs know each other on the dashboard. */
export function whoFromEmail(email: string | undefined): string {
	return email ? email.split('@')[0] : 'someone';
}

const UNDO_ON_PAGE = 'If that was a mistake, press **Undo** at the top of the Swiss or Brackets page (it rolls back the hub, not StartGG).';
export const UNDO_FROM_DASHBOARD = 'It can be brought back from **Undo history** on the dashboard for 7 days.';

export function formatRiskyAction(who: string, action: string, tournamentName: string | undefined, undoHint = UNDO_ON_PAGE): string {
	const where = tournamentName ? ` on ${tournamentName}` : '';
	return `🛠️ **${who}** used **${action}**${where}.${undoHint ? ` ${undoHint}` : ''}`;
}

export async function logRiskyAction(
	email: string | undefined,
	action: string,
	tournamentName?: string,
	undoHint?: string
): Promise<void> {
	const text = formatRiskyAction(whoFromEmail(email), action, tournamentName, undoHint);
	try {
		await Promise.race([
			// No pings: tournament names and actions are plain text, never mentions.
			sendMessagePingingUsers(TALK_TO_BALROG, text, []),
			new Promise((resolve) => setTimeout(resolve, DISCORD_PATIENCE_MS))
		]);
	} catch (e) {
		console.error('[action-log] could not post:', e);
	}
}
