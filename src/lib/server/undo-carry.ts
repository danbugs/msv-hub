/**
 * Undo without losing results. Going back to an undo point removes the mistake, but TOs
 * kept entering results after it, and asking players again is what Undo must spare them.
 *
 * Every result the hub has now is carried onto the restored copy when the same two players
 * still have an undecided set there: the same Swiss round, or the same bracket. A match that
 * was already decided at the undo point is left as it was then, so undoing a result fix does
 * not redo the fix. Bracket results are carried in the order they were entered, so each one
 * seats its players for the next, and redemption seats are filled as main results land.
 */
import type { BracketMatch, BracketState, SwissMatch, TournamentState } from '$lib/types/tournament';
import {
	reportBracketMatch, seatSplitRedemptionArrivals, assignBracketStations,
	isGauntletRedemptionReady, generateGauntletRedemption, streamAppearances
} from '$lib/server/swiss';
import { isAllToMainMode } from '$lib/modes';

export interface CarryResult {
	state: TournamentState;
	/** How many results were carried onto the restored copy. */
	kept: number;
	/** Results that could not be carried, as "A v B (where)". */
	lost: string[];
	/** For each carried bracket result, "bracket:id now" → "bracket:id it landed on". */
	landed: Map<string, string>;
}

const samePair = (a: { topPlayerId?: string; bottomPlayerId?: string }, b: { topPlayerId?: string; bottomPlayerId?: string }) =>
	!!a.topPlayerId && !!a.bottomPlayerId &&
	((a.topPlayerId === b.topPlayerId && a.bottomPlayerId === b.bottomPlayerId) ||
		(a.topPlayerId === b.bottomPlayerId && a.bottomPlayerId === b.topPlayerId));

/** A real set: two players and a winner (not a bye, not a split start's skipped set). */
const isPlayed = (m: { topPlayerId?: string; bottomPlayerId?: string; winnerId?: string }) =>
	!!m.winnerId && !!m.topPlayerId && !!m.bottomPlayerId;

export function carryResultsForward(restored: TournamentState, current: TournamentState): CarryResult {
	const state: TournamentState = structuredClone(restored);
	const tag = new Map(current.entrants.map((e) => [e.id, e.gamerTag]));
	const label = (m: { topPlayerId?: string; bottomPlayerId?: string }, where: string) =>
		`${tag.get(m.topPlayerId ?? '') ?? '?'} v ${tag.get(m.bottomPlayerId ?? '') ?? '?'} (${where})`;
	let kept = 0;
	const lost: string[] = [];

	// ── Swiss ──
	for (const round of current.rounds ?? []) {
		const target = state.rounds?.find((r) => r.number === round.number);
		for (const m of round.matches) {
			if (!m.winnerId) continue;
			const there = target?.matches.find((x) => samePair(x, m));
			if (there?.winnerId) continue; // decided at the undo point: it stays as it was
			if (!there) { lost.push(label(m, `Swiss round ${round.number}`)); continue; }
			const flipped = there.topPlayerId !== m.topPlayerId;
			const copy: Partial<SwissMatch> = {
				winnerId: m.winnerId,
				topScore: flipped ? m.bottomScore : m.topScore,
				bottomScore: flipped ? m.topScore : m.bottomScore,
				isDQ: m.isDQ,
				reportedAt: m.reportedAt
			};
			Object.assign(there, copy);
			kept++;
		}
	}

	// Redemption seats chosen as players arrived depend on the order main results were
	// saved, which a replay can't know: give each seat the main set it took live, and hold
	// it for that player, so redemption results find the same pairs.
	const red = state.brackets?.redemption;
	const liveRed = current.brackets?.redemption;
	if (red?.seatOnArrival && red.arrivals && liveRed?.arrivals) {
		const arrivals = red.arrivals.map((a) => ({ ...a }));
		const pinned: Record<string, string> = {};
		for (const live of liveRed.arrivals) {
			if (!live.entrantId) continue;
			const seat = arrivals.find((a) => a.seed === live.seed);
			const holder = arrivals.find((a) => a.fromMatchId === live.fromMatchId);
			if (!seat || !holder || seat.entrantId || holder.entrantId) continue;
			[seat.fromMatchId, holder.fromMatchId] = [holder.fromMatchId, seat.fromMatchId];
			pinned[live.fromMatchId] = live.entrantId;
		}
		state.brackets!.redemption = { ...red, arrivals, seatOnArrival: { ...red.seatOnArrival, pinned } };
	}

	// ── Brackets, in the order the results were entered ──
	const pending: { name: 'main' | 'redemption'; m: BracketMatch }[] = [];
	for (const name of ['main', 'redemption'] as const) {
		for (const m of current.brackets?.[name]?.matches ?? []) if (isPlayed(m)) pending.push({ name, m });
	}
	pending.sort((a, b) => (a.m.reportedAt ?? 0) - (b.m.reportedAt ?? 0));

	// Decided at the undo point (whoever won then): it stays as it was, so undoing a fix
	// doesn't redo it. Matched by id too, since two players can meet twice in a bracket.
	const decidedThen = (name: 'main' | 'redemption', m: BracketMatch) =>
		restored.brackets?.[name]?.matches.some((x) => x.id === m.id && isPlayed(x) && samePair(x, m)) ?? false;

	const landed = new Map<string, string>();
	const stationsOf = (b?: BracketState) => new Set((b?.matches ?? []).filter((m) => m.station !== undefined && !m.winnerId).map((m) => m.station!));
	// A result can only land once the one before it has seated its players, so keep passing
	// over what is left until a pass carries nothing more.
	let left = pending.filter(({ name, m }) => !decidedThen(name, m));
	for (let pass = 0; pass < 64 && left.length; pass++) {
		const stillLeft: typeof left = [];
		for (const item of left) {
			const bracket = state.brackets?.[item.name];
			// The same set first: two players can meet twice (winners, then losers or grand
			// finals), and only the id tells those apart. Any set of the pair is a fallback
			// only when that id is gone, as in a bracket rebuilt from StartGG.
			const sameId = bracket?.matches.find((x) => x.id === item.m.id);
			let there: BracketMatch | undefined;
			if (sameId) {
				if (sameId.winnerId) { lost.push(label(item.m, `${item.name} bracket`)); continue; }
				if (!samePair(sameId, item.m)) { stillLeft.push(item); continue; } // not seated yet
				there = sameId;
			} else {
				there = bracket?.matches.find((x) => !x.winnerId && samePair(x, item.m));
			}
			if (!bracket || !there) { stillLeft.push(item); continue; }
			const flipped = there.topPlayerId !== item.m.topPlayerId;
			const flip = <T,>(top: T, bottom: T) => (flipped ? [bottom, top] : [top, bottom]) as [T, T];
			const [topChars, bottomChars] = flip(item.m.topCharacters, item.m.bottomCharacters);
			const [topScore, bottomScore] = flip(item.m.topScore, item.m.bottomScore);
			const gameWinners = item.m.gameWinners?.map((g) => (flipped ? (g === 'top' ? 'bottom' : 'top') : g));
			const updated: BracketState = reportBracketMatch(
				bracket, there.id, item.m.winnerId!, topChars, bottomChars, topScore, bottomScore,
				// No settings: stations are given once at the end, so sets keep the ones they have now.
				undefined, item.name, undefined, gameWinners, item.m.isDQ, undefined, state.mode
			);
			const done = updated.matches.find((x) => x.id === there!.id);
			if (done) done.reportedAt = item.m.reportedAt;
			state.brackets![item.name] = updated;
			landed.set(`${item.name}:${item.m.id}`, `${item.name}:${there.id}`);
			if (item.name === 'main') {
				const red = state.brackets!.redemption;
				// A main result on a split night may send someone to redemption.
				if (red?.arrivals) {
					state.brackets!.redemption = seatSplitRedemptionArrivals(updated, red).bracket;
				} else if (!red && current.brackets?.redemption && isAllToMainMode(state.mode) && isGauntletRedemptionReady(updated.matches)) {
					// Redemption existed before the undo and its players are known again: build it
					// the same way the report did, so its results have somewhere to land.
					state.brackets!.redemption = generateGauntletRedemption(updated.matches, state.entrants, state.settings, stationsOf(updated));
				}
			}
			kept++;
		}
		if (stillLeft.length === left.length) { left = stillLeft; break; }
		left = stillLeft;
	}
	for (const { name, m } of left) lost.push(label(m, `${name} bracket`));

	// Pins only steer the replay; later arrivals choose freely again.
	const seated = state.brackets?.redemption;
	if (seated?.seatOnArrival?.pinned) {
		const { pinned: _done, ...rest } = seated.seatOnArrival;
		state.brackets!.redemption = { ...seated, seatOnArrival: rest };
	}

	// Players are standing at the stations the hub sent them to, so an open set that is the
	// same set now keeps that station; any other open set gets one afresh below.
	for (const name of ['main', 'redemption'] as const) {
		for (const m of state.brackets?.[name]?.matches ?? []) {
			if (m.winnerId) continue;
			const now = current.brackets?.[name]?.matches.find((x) => x.id === m.id);
			if (now && !now.winnerId && samePair(now, m)) {
				m.station = now.station; m.isStream = now.isStream; m.calledAt = now.calledAt;
			} else {
				delete m.station; delete m.isStream; delete m.calledAt;
			}
		}
	}
	// Tidy up what a report would have: stations for sets now ready (neither bracket on the
	// other's stations), a Swiss round's finish time, and the night's end.
	const streaming = (b?: BracketState) => b?.matches.some((m) => m.isStream && !m.winnerId) ?? false;
	if (state.brackets?.main && state.settings) {
		// The stream set may be in the other bracket: one set on stream at a time.
		state.brackets.main = assignBracketStations(state.brackets.main, state.settings, 'main', streaming(state.brackets.redemption), streamAppearances(state), stationsOf(state.brackets.redemption), state.mode);
		if (state.brackets.redemption) {
			state.brackets.redemption = assignBracketStations(state.brackets.redemption, state.settings, 'redemption', streaming(state.brackets.main), undefined, stationsOf(state.brackets.main), state.mode);
		}
	}
	for (const r of state.rounds ?? []) {
		if (!r.completedAt && r.matches.length && r.matches.every((m) => m.winnerId)) {
			r.completedAt = Math.max(...r.matches.map((m) => m.reportedAt ?? 0)) || undefined;
		}
	}
	const brackets = Object.values(state.brackets ?? {}).filter(Boolean) as BracketState[];
	if (state.phase === 'brackets' && brackets.length && current.phase === 'completed' &&
		brackets.every((b) => b.matches.filter((m) => m.topPlayerId && m.bottomPlayerId).every((m) => m.winnerId))) {
		state.phase = 'completed';
		state.phaseTimestamps = { ...state.phaseTimestamps, bracketsCompletedAt: current.phaseTimestamps?.bracketsCompletedAt };
	}

	return { state, kept, lost, landed };
}
