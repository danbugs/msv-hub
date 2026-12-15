/**
 * What pressing Undo would throw away: going back to a snapshot drops every result
 * entered and every round started after it was taken. The TO sees this before
 * confirming, so an undo meant for one mistake does not silently erase twenty sets.
 */
import type { TournamentState } from '$lib/types/tournament';

export interface UndoEffect {
	/** Results the hub has now that it did not have (or had differently) in the snapshot. */
	resultsLost: number;
	/** Swiss rounds started after the snapshot. */
	roundsLost: number;
	/** Set when the undo also changes the phase, e.g. from brackets back to Swiss. */
	phaseChange?: { from: TournamentState['phase']; to: TournamentState['phase'] };
}

function swissResults(t: TournamentState): Map<string, string> {
	const out = new Map<string, string>();
	for (const r of t.rounds ?? []) {
		for (const m of r.matches) if (m.winnerId) out.set(`${r.number}:${m.id}`, m.winnerId);
	}
	return out;
}

function bracketResults(t: TournamentState): Map<string, string> {
	const out = new Map<string, string>();
	for (const [name, b] of Object.entries(t.brackets ?? {})) {
		if (!b) continue;
		// Byes and a split start's never-played opening sets carry a winner without a set.
		for (const m of b.matches) if (m.winnerId && m.topPlayerId && m.bottomPlayerId) out.set(`${name}:${m.id}`, m.winnerId);
	}
	return out;
}

function countLost(now: Map<string, string>, then: Map<string, string>): number {
	let lost = 0;
	for (const [k, w] of now) if (then.get(k) !== w) lost++;
	return lost;
}

export function describeUndo(current: TournamentState, snapshot: TournamentState): UndoEffect {
	const effect: UndoEffect = {
		resultsLost: countLost(swissResults(current), swissResults(snapshot)) + countLost(bracketResults(current), bracketResults(snapshot)),
		roundsLost: Math.max(0, (current.rounds?.length ?? 0) - (snapshot.rounds?.length ?? 0))
	};
	if (current.phase !== snapshot.phase) effect.phaseChange = { from: current.phase, to: snapshot.phase };
	return effect;
}

const PHASE_NAMES: Record<TournamentState['phase'], string> = { swiss: 'Swiss', brackets: 'brackets', completed: 'finished' };

/** One line per thing that would be lost, for the confirm dialog. Empty when nothing is. */
export function undoEffectLines(e: UndoEffect): string[] {
	const lines: string[] = [];
	if (e.phaseChange) lines.push(`The tournament goes back from ${PHASE_NAMES[e.phaseChange.from]} to ${PHASE_NAMES[e.phaseChange.to]}.`);
	if (e.roundsLost) lines.push(`${e.roundsLost} Swiss round${e.roundsLost === 1 ? '' : 's'} started since then will be removed.`);
	if (e.resultsLost) lines.push(`${e.resultsLost} result${e.resultsLost === 1 ? '' : 's'} entered since then will be lost (re-enter them, or sync from StartGG if they are there).`);
	return lines;
}

/**
 * Undo rolls back the hub, never StartGG. So whatever the hub knows *about StartGG* must
 * stay as it is now: which events and phases are linked, whether main and redemption are
 * already pushed, each player's StartGG entrant and each set's StartGG id. Restoring an old
 * "main not pushed yet" would make the next sync push main again onto a bracket that already
 * has results; restoring set ids from before a phase reset would report into deleted sets.
 */
/** Bracket match ids carry their bracket's name: main-W1-0, redemption-L2-3. */
const isBracketMatchId = (id: string) => id.startsWith('main-') || id.startsWith('redemption-');

export function keepStartggState(snapshot: TournamentState, current: TournamentState): TournamentState {
	const out: TournamentState = structuredClone(snapshot);
	const linked = [
		'startggEventId', 'startggEventSlug', 'startggPhase1Id', 'startggPhase1Groups',
		'startggFinalStandingsPhaseId', 'startggFinalStandingsPhaseGroupId',
		'startggMainBracketEventId', 'startggRedemptionBracketEventId'
	] as const;
	for (const k of linked) (out as unknown as Record<string, unknown>)[k] = current[k];

	if (current.startggSync) {
		const base = out.startggSync ?? { splitConfirmed: false, pendingBracketMatchIds: [], errors: [] };
		// A queued result counts as sent only if it left the queue *and* the hub still has the
		// same winner for that match: that is what a successful report leaves behind. Queueing
		// it again would re-report (or reset and re-report) a set StartGG already has. Results
		// that left the queue another way (a sync from StartGG or a reset dropped them) stay
		// queued, or they would never reach StartGG.
		const queuedNow = new Set(current.startggSync.pendingBracketMatchIds);
		const winnerNow = (key: string) => {
			const [name, matchId] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
			return current.brackets?.[name as 'main' | 'redemption']?.matches.find((m) => m.id === matchId)?.winnerId;
		};
		const winnerThen = (key: string) => {
			const [name, matchId] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
			return out.brackets?.[name as 'main' | 'redemption']?.matches.find((m) => m.id === matchId)?.winnerId;
		};
		const sent = (key: string) => !queuedNow.has(key) && !!winnerThen(key) && winnerNow(key) === winnerThen(key);
		const pending = base.pendingBracketMatchIds.filter((key) => !sent(key));
		const pendingMatchIds = new Set(pending.map((key) => key.slice(key.indexOf(':') + 1)));
		out.startggSync = {
			...base,
			pendingBracketMatchIds: pending,
			// Bracket errors follow the queue rebuilt above. Every other error (a Swiss report
			// that failed, a bracket report that was never queued) says StartGG lacks a result,
			// which an undo does not change: keep today's.
			errors: [
				...current.startggSync.errors.filter((e) => !isBracketMatchId(e.matchId)),
				...base.errors.filter((e) => isBracketMatchId(e.matchId) && pendingMatchIds.has(e.matchId))
			],
			splitConfirmed: current.startggSync.splitConfirmed,
			mainBracketPushed: current.startggSync.mainBracketPushed,
			redemptionHeld: current.startggSync.redemptionHeld,
			pendingPhaseReset: current.startggSync.pendingPhaseReset
		};
	}

	const entrantIds = new Map(current.entrants.map((e) => [e.id, e.startggEntrantId]));
	for (const e of out.entrants) if (entrantIds.has(e.id)) e.startggEntrantId = entrantIds.get(e.id);

	const swissSets = new Map<string, string | undefined>();
	for (const r of current.rounds ?? []) for (const m of r.matches) swissSets.set(`${r.number}:${m.id}`, m.startggSetId);
	for (const r of out.rounds ?? []) {
		for (const m of r.matches) {
			const key = `${r.number}:${m.id}`;
			if (swissSets.has(key)) m.startggSetId = swissSets.get(key);
		}
	}
	const bracketSets = new Map<string, string | undefined>();
	for (const [name, b] of Object.entries(current.brackets ?? {})) for (const m of b?.matches ?? []) bracketSets.set(`${name}:${m.id}`, m.startggSetId);
	for (const [name, b] of Object.entries(out.brackets ?? {})) {
		for (const m of b?.matches ?? []) {
			const key = `${name}:${m.id}`;
			if (bracketSets.has(key)) m.startggSetId = bracketSets.get(key);
		}
	}
	return out;
}
