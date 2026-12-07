import { describe, it, expect } from 'vitest';
import { finishedBracketRounds, swissRoundFinish, formatRoundFinish, formatDuration, formatVancouverTime } from './round-timing';
import { generateBracket, reportBracketMatch, prebuildSplitRedemption, seatSplitRedemptionArrivals } from '$lib/server/swiss';
import type { BracketState, TournamentState } from '$lib/types/tournament';

const at = (iso: string) => new Date(iso).getTime();
const base = (brackets: TournamentState['brackets']): TournamentState => ({
	slug: 't', name: 't', phase: 'brackets', entrants: [], rounds: [], currentRound: 3,
	settings: { numRounds: 3, numStations: 16, streamStation: 16 }, createdAt: 0, updatedAt: 0,
	phaseTimestamps: { swissStartedAt: at('2026-12-08T01:00:00Z'), bracketsStartedAt: at('2026-12-08T02:00:00Z') },
	brackets
} as unknown as TournamentState);

/**
 * What the dashboard saves is not quite what the bracket engine returns: when a result is
 * merged into the saved bracket, a bye that the engine advanced keeps its player but is
 * not always marked with a winner. Finished rounds have to be recognised in that form.
 */
const asSaved = (b: BracketState): BracketState => ({
	...b,
	matches: b.matches.map((m) => (m.winnerId && !(m.topPlayerId && m.bottomPlayerId) ? { ...m, winnerId: undefined } : m))
});

/** Play a night to the end in random order; return which rounds were announced and any announced too early. */
function playNight(n: number, winners: number | undefined, seedNum: number) {
	const players = Array.from({ length: n }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
	let main: BracketState = generateBracket('main', players, [], undefined, undefined, winners);
	let red: BracketState | undefined = winners ? prebuildSplitRedemption(main) : undefined;
	const announced = new Set<string>();
	const early: string[] = [];
	const played = new Set<string>();
	let x = seedNum; const rand = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0xffffffff; };
	for (let guard = 0; guard < 600; guard++) {
		const open = [
			...main.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId).map((m) => ['main', m] as const),
			...(red?.matches ?? []).filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId).map((m) => ['redemption', m] as const)
		];
		if (!open.length) break;
		const [which, m] = open[Math.floor(rand() * open.length)];
		const winner = rand() < 0.5 ? m.topPlayerId! : m.bottomPlayerId!;
		if (which === 'main') { main = reportBracketMatch(main, m.id, winner); if (red) red = seatSplitRedemptionArrivals(main, red).bracket; }
		else red = reportBracketMatch(red!, m.id, winner);
		const justPlayed = `${which}:${m.id.includes('-GFR-') ? 'GFR' : m.round > 0 ? `W${m.round}` : `L${-m.round}`}`;
		// The strict check: no set is ever played in a round that was already announced.
		if (announced.has(justPlayed)) early.push(`${justPlayed} (set played after it was announced)`);
		played.add(justPlayed);
		const saved = base({ main: asSaved(main), ...(red ? { redemption: asSaved(red) } : {}) });
		for (const name of ['main', 'redemption'] as const) {
			const bracket = name === 'main' ? main : red;
			for (const finish of finishedBracketRounds(saved, name)) {
				const code = finish.key.split(':')[1];
				const stillToPlay = bracket!.matches.some((q) => (q.id.includes('-GFR-') ? 'GFR' : q.round > 0 ? `W${q.round}` : `L${-q.round}`) === code && q.topPlayerId && q.bottomPlayerId && !q.winnerId);
				if (stillToPlay) early.push(`${name}:${code}`);
				announced.add(`${name}:${code}`);
			}
		}
	}
	// A reset that was created and then dropped is not a round; everything else that had a set is.
	return { announced, early, played };
}

describe('round finish detection', () => {
	it('announces every round that had a set, and none early, at every size and in any order', () => {
		const missed: string[] = [];
		const early: string[] = [];
		for (let n = 16; n <= 32; n++) {
			for (const winners of [Math.ceil(n / 2), undefined]) {
				for (const seedNum of [7, 99, 1234]) {
					const night = playNight(n, winners, seedNum + n);
					for (const round of night.played) if (!night.announced.has(round)) missed.push(`${n}/${winners ?? 'all'} #${seedNum}: ${round}`);
					for (const round of night.early) early.push(`${n}/${winners ?? 'all'} #${seedNum}: ${round}`);
				}
			}
		}
		expect(early).toEqual([]);
		expect(missed).toEqual([]);
	});

	it('22 players tonight: the rounds that should exist are the ones announced', () => {
		const { announced } = playNight(22, 11, 99);
		for (const k of ['main:W1', 'main:W2', 'main:W3', 'main:W4', 'main:W5', 'main:L1', 'main:L7', 'redemption:W1', 'redemption:W2', 'redemption:L1', 'redemption:L5']) expect([...announced], k).toContain(k);
	});

	it('a redemption round is not done while a seat in it is still held for someone in main', () => {
		const players = Array.from({ length: 32 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		let main: BracketState = generateBracket('main', players, [], undefined, undefined, 16);
		let red: BracketState = prebuildSplitRedemption(main);
		// Play main losers round 1 except one set, then the redemption sets that are ready.
		const l1 = main.matches.filter((m) => m.round === -1 && m.topPlayerId && m.bottomPlayerId);
		for (const m of l1.slice(0, -1)) { main = reportBracketMatch(main, m.id, m.topPlayerId!); red = seatSplitRedemptionArrivals(main, red).bracket; }
		let reported = 0;
		for (let guard = 0; guard < 20; guard++) {
			const m = red.matches.find((q) => q.round === -1 && q.topPlayerId && q.bottomPlayerId && !q.winnerId);
			if (!m) break;
			red = reportBracketMatch(red, m.id, m.topPlayerId!); reported++;
		}
		expect(reported).toBeGreaterThan(0);
		expect(finishedBracketRounds(base({ main: asSaved(main), redemption: asSaved(red) }), 'redemption').map((f) => f.label)).toEqual([]);
	});

	it('names the finals, and measures a round from when it could first be played', () => {
		const players = Array.from({ length: 4 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		let b: BracketState = generateBracket('main', players, []);
		const stamp = (id: string, iso: string) => { b = { ...b, matches: b.matches.map((m) => (m.id === id ? { ...m, reportedAt: at(iso) } : m)) }; };
		const w1 = b.matches.filter((m) => m.round === 1);
		b = reportBracketMatch(b, w1[0].id, w1[0].topPlayerId!); stamp(w1[0].id, '2026-12-08T02:10:00Z');
		b = reportBracketMatch(b, w1[1].id, w1[1].topPlayerId!); stamp(w1[1].id, '2026-12-08T02:14:00Z');
		const first = finishedBracketRounds(base({ main: b }), 'main').find((f) => f.label === 'Main WR1')!;
		expect(first.label).toBe('Main WR1');
		expect(first.sets).toBe(2);
		// No set feeds winners round 1, so it runs from the start of brackets (7:00 PM) to 7:14.
		expect(formatRoundFinish(first, at('2026-12-08T01:00:00Z'))).toBe('⏱️ **Main WR1** done at 7:14 PM · took 14 min · 2 sets · 1 h 14 min since the start');
		const wf = b.matches.find((m) => m.round === 2)!;
		b = reportBracketMatch(b, wf.id, wf.topPlayerId!); stamp(wf.id, '2026-12-08T02:30:00Z');
		const final = finishedBracketRounds(base({ main: b }), 'main').find((f) => f.label === 'Main Winners Final')!;
		expect(final).toBeDefined();
		// It could start when the later of its two feeding sets ended, at 7:14.
		expect(final.finishedAt - final.startedAt!).toBe(16 * 60000);
	});

	it('Swiss rounds: done only when every set has a result', () => {
		const round = { number: 1, status: 'active', startedAt: at('2026-12-08T01:04:00Z'), matches: [
			{ id: 'a', topPlayerId: 'p1', bottomPlayerId: 'p2', winnerId: 'p1', reportedAt: at('2026-12-08T01:20:00Z') },
			{ id: 'b', topPlayerId: 'p3', bottomPlayerId: 'p4' }
		] };
		const t = { ...base(undefined), rounds: [round] } as unknown as TournamentState;
		expect(swissRoundFinish(t, 1)).toBeNull();
		(round.matches[1] as Record<string, unknown>).winnerId = 'p4';
		(round.matches[1] as Record<string, unknown>).reportedAt = at('2026-12-08T01:28:00Z');
		expect(formatRoundFinish(swissRoundFinish(t, 1)!, at('2026-12-08T01:04:00Z'))).toBe('⏱️ **Swiss R1** done at 6:28 PM · took 24 min · 2 sets · 24 min since the start');
	});

	it('formats durations and the Vancouver clock', () => {
		expect(formatDuration(65 * 60000)).toBe('1 h 5 min');
		expect(formatDuration(120 * 60000)).toBe('2 h');
		expect(formatVancouverTime(at('2026-12-08T07:05:00Z'))).toBe('12:05 AM');
		expect(formatVancouverTime(at('2026-12-08T19:00:00Z'))).toBe('12:00 PM');
	});
});
