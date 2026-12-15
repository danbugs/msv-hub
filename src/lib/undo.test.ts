import { describe, it, expect } from 'vitest';
import { describeUndo, undoEffectLines, keepStartggState } from './undo';
import type { TournamentState } from './types/tournament';

const swiss = (results: (string | undefined)[][]): TournamentState => ({
	slug: 't', name: 'T', phase: 'swiss', currentRound: results.length,
	rounds: results.map((r, i) => ({ number: i + 1, status: 'active', matches: r.map((w, j) => ({ id: `m${j}`, topPlayerId: 'a', bottomPlayerId: 'b', winnerId: w })) }))
} as unknown as TournamentState);

describe('describeUndo', () => {
	it('counts results entered after the undo point', () => {
		const e = describeUndo(swiss([['a', 'b', undefined]]), swiss([['a', undefined, undefined]]));
		expect(e).toEqual({ resultsLost: 1, roundsLost: 0 });
		expect(undoEffectLines(e)).toEqual(['1 result entered since then will be lost (re-enter them, or sync from StartGG if they are there).']);
	});

	it('counts a changed result and a started round', () => {
		const e = describeUndo(swiss([['b'], [undefined]]), swiss([['a']]));
		expect(e.resultsLost).toBe(1);
		expect(e.roundsLost).toBe(1);
	});

	it('notes a phase change and ignores byes in brackets', () => {
		const now = { ...swiss([['a']]), phase: 'brackets', brackets: { main: { matches: [
			{ id: 'x', topPlayerId: 'a', winnerId: 'a' },
			{ id: 'y', topPlayerId: 'a', bottomPlayerId: 'b', winnerId: 'b' }
		] } } } as unknown as TournamentState;
		const e = describeUndo(now, swiss([['a']]));
		expect(e).toEqual({ resultsLost: 1, roundsLost: 0, phaseChange: { from: 'brackets', to: 'swiss' } });
		expect(undoEffectLines(e)[0]).toBe('The tournament goes back from brackets to Swiss.');
	});

	it('says nothing when nothing is lost', () => {
		expect(undoEffectLines(describeUndo(swiss([['a']]), swiss([['a']])))).toEqual([]);
	});
});

describe('keepStartggState', () => {
	it('restores the hub but keeps what it knows about StartGG as it is now', () => {
		const snap = {
			...swiss([['a', undefined]]), entrants: [{ id: 'a', startggEntrantId: 1 }, { id: 'b', startggEntrantId: 2 }],
			startggMainBracketEventId: undefined,
			startggSync: { splitConfirmed: false, mainBracketPushed: false, redemptionHeld: true, pendingBracketMatchIds: ['main:x'], errors: [] }
		} as unknown as TournamentState;
		snap.rounds[0].matches[0].startggSetId = 'old-set';
		const now = {
			...swiss([['a', 'b']]), entrants: [{ id: 'a', startggEntrantId: 11 }, { id: 'b', startggEntrantId: 12 }],
			startggMainBracketEventId: 99,
			startggSync: { splitConfirmed: true, mainBracketPushed: true, redemptionHeld: false, pendingBracketMatchIds: [], errors: [] }
		} as unknown as TournamentState;
		now.rounds[0].matches[0].startggSetId = 'new-set';
		const out = keepStartggState(snap, now);
		// The hub's results come back...
		expect(out.rounds[0].matches[1].winnerId).toBeUndefined();
		// Queued then, but nothing shows it was reported since (no such match now): kept.
		expect(out.startggSync!.pendingBracketMatchIds).toEqual(['main:x']);
		// ...but StartGG's side stays as it is now.
		expect(out.startggMainBracketEventId).toBe(99);
		expect(out.startggSync).toMatchObject({ splitConfirmed: true, mainBracketPushed: true, redemptionHeld: false });
		expect(out.entrants.map((e) => e.startggEntrantId)).toEqual([11, 12]);
		expect(out.rounds[0].matches[0].startggSetId).toBe('new-set');
		// The snapshot itself is not changed.
		expect(snap.rounds[0].matches[0].startggSetId).toBe('old-set');
	});
});

describe('keepStartggState and the report queue', () => {
	const withMain = (winner: string | undefined, queue: string[]) => ({
		...swiss([]), entrants: [],
		brackets: { main: { matches: [{ id: 'main-W2-1', topPlayerId: 'a', bottomPlayerId: 'b', winnerId: winner }] } },
		startggSync: { splitConfirmed: true, pendingBracketMatchIds: queue, errors: queue.length ? [{ matchId: 'main-W2-1', message: 'x', ts: 1 }] : [] }
	}) as unknown as TournamentState;

	it('does not queue again a result that has been reported since', () => {
		const out = keepStartggState(withMain('a', ['main:main-W2-1']), withMain('a', []));
		expect(out.startggSync!.pendingBracketMatchIds).toEqual([]);
		expect(out.startggSync!.errors).toEqual([]);
	});

	it('keeps queued a result that a sync from StartGG dropped without sending', () => {
		const out = keepStartggState(withMain('a', ['main:main-W2-1']), withMain(undefined, []));
		expect(out.startggSync!.pendingBracketMatchIds).toEqual(['main:main-W2-1']);
		expect(out.startggSync!.errors).toHaveLength(1);
	});

	it("keeps today's Swiss errors whatever the snapshot had", () => {
		const now = withMain('a', []);
		now.startggSync!.errors = [{ matchId: 'r2-m3', message: 'swiss failed', ts: 2 }];
		const out = keepStartggState(withMain('a', ['main:main-W2-1']), now);
		expect(out.startggSync!.errors.map((e) => e.matchId)).toEqual(['r2-m3']);
	});
});
