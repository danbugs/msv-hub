/**
 * When a round of the night finishes: which round, how many sets, when it could first be
 * played and when its last result came in. Plain functions over the tournament state, so
 * the message Balrog posts can be tested without a tournament running.
 */
import type { BracketMatch, BracketState, TournamentState } from '$lib/types/tournament';
import { vancouverWallClock } from '$lib/vancouver-time';

export interface RoundFinish {
	/** Stable name for this round of this run, used to post about it only once. */
	key: string;
	label: string;
	sets: number;
	/** When the round could first be played; null if nothing in the state says. */
	startedAt: number | null;
	finishedAt: number;
}

const isPlayed = (m: BracketMatch) => !!(m.winnerId && m.topPlayerId && m.bottomPlayerId);

/** Swiss round `number`, once every set in it has a result. */
export function swissRoundFinish(tournament: TournamentState, number: number): RoundFinish | null {
	const round = tournament.rounds.find((r) => r.number === number);
	if (!round || round.matches.length === 0 || round.matches.some((m) => !m.winnerId)) return null;
	const reported = round.matches.map((m) => m.reportedAt).filter((t): t is number => typeof t === 'number');
	return {
		key: `swiss:${number}:${round.startedAt ?? 0}`,
		label: `Swiss R${number}`,
		sets: round.matches.length,
		startedAt: round.startedAt ?? null,
		finishedAt: reported.length ? Math.max(...reported) : Date.now()
	};
}

/**
 * Every round of a bracket in which nothing is left to play and at least one set was
 * played. Byes and matches nobody can reach don't count as sets and don't hold a round
 * open; a match still waiting for a player (from an earlier set, or from main in a
 * redemption bracket that is filling) does.
 *
 * All finished rounds are returned, not only the one the latest result belongs to: a
 * round can also be finished by something that happens elsewhere, such as a player
 * arriving from main into a seat with nobody opposite. The caller posts each one once.
 */
export function finishedBracketRounds(tournament: TournamentState, bracketName: 'main' | 'redemption'): RoundFinish[] {
	const bracket = tournament.brackets?.[bracketName];
	if (!bracket) return [];
	const isReset = (m: BracketMatch) => m.id.includes('-GFR-');

	const feeders = new Map<string, BracketMatch[]>();
	for (const m of bracket.matches) {
		for (const next of [m.winnerNextMatchId, m.loserNextMatchId]) {
			if (next) feeders.set(next, [...(feeders.get(next) ?? []), m]);
		}
	}
	// A match is still open if it has no winner and either has both players, holds a seat
	// for someone on their way, or can still be sent a player by an open match before it.
	// One player and nothing that can send another is a bye, whether or not the saved state
	// has marked it with a winner yet; no players and nothing coming is a match nobody reaches.
	const openMemo = new Map<string, boolean>();
	const isOpen = (m: BracketMatch): boolean => {
		const hit = openMemo.get(m.id);
		if (hit !== undefined) return hit;
		openMemo.set(m.id, false); // guards against a cycle; brackets have none
		const open = !m.winnerId && (
			!!(m.topPlayerId && m.bottomPlayerId) ||
			!!(m.topPendingSeed || m.bottomPendingSeed) ||
			(feeders.get(m.id) ?? []).some(isOpen)
		);
		openMemo.set(m.id, open);
		return open;
	};

	const bracketsStartedAt = tournament.phaseTimestamps?.bracketsStartedAt ?? null;
	// A redemption player arrives when the main set that sent them over is reported.
	const arrivedAt = new Map<string, number>();
	if (bracket.arrivals && tournament.brackets?.main) {
		const mainById = new Map(tournament.brackets.main.matches.map((m) => [m.id, m]));
		for (const a of bracket.arrivals) {
			const at = a.entrantId ? mainById.get(a.fromMatchId)?.reportedAt : undefined;
			if (a.entrantId && typeof at === 'number') arrivedAt.set(a.entrantId, at);
		}
	}
	// A set can start once both players are there: after the sets that sent them, or
	// after they arrived from main, or at the start of brackets if neither applies.
	const readyAt = (m: BracketMatch): number | null => {
		const times: number[] = [];
		for (const f of feeders.get(m.id) ?? []) if (isPlayed(f) && typeof f.reportedAt === 'number') times.push(f.reportedAt);
		for (const id of [m.topPlayerId, m.bottomPlayerId]) {
			const at = id ? arrivedAt.get(id) : undefined;
			if (typeof at === 'number') times.push(at);
		}
		if (times.length) return Math.max(...times);
		return bracketsStartedAt;
	};

	// The reset shares nothing with the round it is numbered after: it is its own round.
	const groups = new Map<string, BracketMatch[]>();
	for (const m of bracket.matches) {
		const code = roundCode(bracket, m);
		groups.set(code, [...(groups.get(code) ?? []), m]);
	}
	const finishes: RoundFinish[] = [];
	for (const [code, inRound] of groups) {
		if (inRound.some(isOpen)) continue;
		const played = inRound.filter(isPlayed);
		if (played.length === 0) continue;
		const starts = played.map(readyAt).filter((t): t is number => typeof t === 'number');
		const ends = played.map((m) => m.reportedAt).filter((t): t is number => typeof t === 'number');
		finishes.push({
			key: `${bracketName}:${code}:${bracketsStartedAt ?? tournament.createdAt ?? 0}`,
			label: `${bracketName === 'main' ? 'Main' : 'Redemption'} ${roundName(bracket, played[0])}`,
			sets: played.length,
			startedAt: starts.length ? Math.min(...starts) : null,
			finishedAt: ends.length ? Math.max(...ends) : Date.now()
		});
	}
	return finishes.sort((x, y) => x.finishedAt - y.finishedAt);
}

function roundCode(bracket: BracketState, m: BracketMatch): string {
	if (m.id.includes('-GFR-')) return 'GFR';
	return m.round > 0 ? `W${m.round}` : `L${-m.round}`;
}

function roundName(bracket: BracketState, m: BracketMatch): string {
	if (m.id.includes('-GFR-')) return 'Grand Final reset';
	const regular = bracket.matches.filter((x) => !x.id.includes('-GFR-'));
	const lastWinners = Math.max(...regular.filter((x) => x.round > 0).map((x) => x.round));
	const lastLosers = Math.max(0, ...regular.filter((x) => x.round < 0).map((x) => -x.round));
	if (m.round === lastWinners) return 'Grand Final';
	if (m.round === lastWinners - 1) return 'Winners Final';
	if (m.round < 0 && -m.round === lastLosers) return 'Losers Final';
	return m.round > 0 ? `WR${m.round}` : `LR${-m.round}`;
}

/** "24 min", "1 h 5 min". */
export function formatDuration(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / 60000));
	if (minutes < 60) return `${minutes} min`;
	const h = Math.floor(minutes / 60), m = minutes % 60;
	return m ? `${h} h ${m} min` : `${h} h`;
}

/** "7:22 PM", on the Vancouver clock. */
export function formatVancouverTime(ms: number): string {
	const local = vancouverWallClock(new Date(ms));
	const h = local.getUTCHours(), m = local.getUTCMinutes();
	return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** The line Balrog posts. `nightStartedAt` is when Swiss round 1 started, if known. */
export function formatRoundFinish(finish: RoundFinish, nightStartedAt?: number | null): string {
	const parts = [`⏱️ **${finish.label}** done at ${formatVancouverTime(finish.finishedAt)}`];
	if (finish.startedAt !== null && finish.finishedAt >= finish.startedAt) parts.push(`took ${formatDuration(finish.finishedAt - finish.startedAt)}`);
	parts.push(`${finish.sets} set${finish.sets === 1 ? '' : 's'}`);
	if (nightStartedAt && finish.finishedAt >= nightStartedAt) parts.push(`${formatDuration(finish.finishedAt - nightStartedAt)} since the start`);
	return parts.join(' · ');
}
