import { describe, it, expect } from 'vitest';
import { carryResultsForward } from './undo-carry';
import type { TournamentState } from '$lib/types/tournament';
import { generateBracket, reportBracketMatch, prebuildSplitRedemption, seatSplitRedemptionArrivals, orderLosersStartByRecord } from './swiss';
import type { BracketState } from '$lib/types/tournament';

function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }

/** A split night played to the end of main's losers round 2, seating redemption as it goes. */
function night(n: number, trial: number, mode: 'planned' | 'arrival', batch = false) {
	const r = rng(trial * 7919 + n);
	const ids = Array.from({ length: n }, (_, i) => `p${i + 1}`);
	const wins = new Map(ids.map((id, i) => { let w = 0; for (let k = 0; k < 3; k++) if (r() < 0.75 - 0.5 * i / n) w++; return [id, w]; }));
	const players = [...ids].sort((a, b) => wins.get(b)! - wins.get(a)!).map((entrantId, i) => ({ entrantId, seed: i + 1 }));
	const wc = Math.ceil(n / 2);
	let main: BracketState = generateBracket('main', orderLosersStartByRecord(players, wc, wins, new Map()), [], undefined, undefined, wc);
	let red = prebuildSplitRedemption(main, new Map(), wins);
	const floatIds = new Set(red.seatOnArrival?.matchIds ?? []);
	if (mode === 'planned') delete red.seatOnArrival;
	let t = 0;
	for (let guard = 0; guard < 400; guard++) {
		const open = main.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId && (m.round === 1 || m.round === -1 || m.round === -2));
		if (!open.length) break;
		const m = open[Math.floor(r() * open.length)];
		main = reportBracketMatch(main, m.id, r() < 0.5 ? m.topPlayerId! : m.bottomPlayerId!);
		main.matches.find((x) => x.id === m.id)!.reportedAt = ++t;
		if (!batch) red = seatSplitRedemptionArrivals(main, red).bracket;
	}
	if (batch) red = seatSplitRedemptionArrivals(main, red).bracket;
	return { red, wins, floatIds, main };
}

describe('redemption winners side seated on arrival', () => {
	it('only the winners-side opening sets wait for arrivals', () => {
		const { red, floatIds } = night(32, 1, 'arrival');
		expect(floatIds.size).toBeGreaterThan(0);
		for (const id of floatIds) expect(red.matches.find((m) => m.id === id)!.round).toBeGreaterThan(0);
	});

	for (const batch of [false, true]) {
		it(`seats everyone once, each where main says they came from${batch ? ' (all at once)' : ''}`, () => {
			for (const n of [12, 16, 24, 32, 40]) for (let trial = 0; trial < 20; trial++) {
				const { red, main } = night(n, trial, 'arrival', batch);
				const seated = red.arrivals!.map((a) => a.entrantId);
				expect(seated.every(Boolean)).toBe(true);
				expect(new Set(seated).size).toBe(seated.length);
				for (const a of red.arrivals!) {
					const src = main.matches.find((m) => m.id === a.fromMatchId)!;
					expect(a.entrantId).toBe(src.winnerId === src.topPlayerId ? src.bottomPlayerId : src.topPlayerId);
					const seat = red.matches.find((m) => m.round === 1 || m.round === -1 ? m.topPlayerId === a.entrantId || m.bottomPlayerId === a.entrantId : false);
					if (seat) expect([seat.topPlayerId, seat.bottomPlayerId]).toContain(a.entrantId);
				}
			}
		});
	}

	it('pairs equal records tonight far more often than planned seats', () => {
		let planned = 0, arrival = 0;
		for (let trial = 0; trial < 60; trial++) for (const n of [16, 32]) {
			for (const mode of ['planned', 'arrival'] as const) {
				const { red, wins, floatIds, main } = night(n, trial, mode);
				const tonight = (id: string) => wins.get(id)! + main.matches.filter((m) => m.winnerId === id && m.topPlayerId && m.bottomPlayerId).length;
				const same = red.matches.filter((m) => floatIds.has(m.id) && tonight(m.topPlayerId!) === tonight(m.bottomPlayerId!)).length;
				if (mode === 'planned') planned += same; else arrival += same;
			}
		}
		expect(arrival).toBeGreaterThan(planned * 1.2);
	});
	it('an undo keeps the seats chosen live, whatever order main results were saved in', () => {
		for (let trial = 0; trial < 30; trial++) {
			const n = 24;
			const r = rng(trial + 99);
			const ids = Array.from({ length: n }, (_, i) => `p${i + 1}`);
			const wins = new Map(ids.map((id, i) => [id, i < 6 ? 3 : i < 12 ? 2 : i < 18 ? 1 : 0]));
			const players = ids.map((entrantId, i) => ({ entrantId, seed: i + 1 }));
			let main: BracketState = generateBracket('main', orderLosersStartByRecord(players, 12, wins, new Map()), [], undefined, undefined, 12);
			const red0 = prebuildSplitRedemption(main, new Map(), wins);
			let red = red0;
			const base = (m: BracketState, rd: BracketState) => ({
				slug: 't', name: 'T', phase: 'brackets', currentRound: 3, mode: 'experimental2',
				entrants: ids.map((id) => ({ id, gamerTag: id })), rounds: [], brackets: { main: m, redemption: rd }
			} as unknown as TournamentState);
			const then = base(main, red0);
			let clock = 0;
			for (let guard = 0; guard < 400; guard++) {
				const open = main.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId && (m.round === 1 || m.round === -1 || m.round === -2));
				if (!open.length) break;
				const m = open[Math.floor(r() * open.length)];
				main = reportBracketMatch(main, m.id, r() < 0.5 ? m.topPlayerId! : m.bottomPlayerId!);
				// Saved out of order now and then: the time says earlier than it was seated.
				main.matches.find((x) => x.id === m.id)!.reportedAt = (clock += 10) - (r() < 0.3 ? 15 : 0);
				red = seatSplitRedemptionArrivals(main, red).bracket;
			}
			const out = carryResultsForward(then, base(main, red));
			const pairs = (b: BracketState) => b.matches.filter((m) => m.round === 1 && m.topPlayerId && m.bottomPlayerId).map((m) => `${m.id}:${[m.topPlayerId, m.bottomPlayerId].sort()}`).sort();
			expect(pairs(out.state.brackets!.redemption!)).toEqual(pairs(red));
			expect(out.state.brackets!.redemption!.seatOnArrival?.pinned).toBeUndefined();
		}
	});
});
