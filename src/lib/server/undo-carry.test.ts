import { describe, it, expect } from 'vitest';
import { carryResultsForward } from './undo-carry';
import { generateBracket, reportBracketMatch, prebuildSplitRedemption, assignBracketStations } from './swiss';
import type { BracketState, TournamentState } from '$lib/types/tournament';

const ids = Array.from({ length: 8 }, (_, i) => `p${i + 1}`);
const base = (main: BracketState, extra: Partial<TournamentState> = {}): TournamentState => ({
	slug: 't', name: 'T', phase: 'brackets', currentRound: 1, mode: 'default',
	entrants: ids.map((id) => ({ id, gamerTag: id.toUpperCase() })),
	settings: { numStations: 8, streamStation: 1 },
	rounds: [], brackets: { main }, ...extra
} as unknown as TournamentState);

const fresh = () => generateBracket('main', ids.map((entrantId, i) => ({ entrantId, seed: i + 1 })), []);
const openSet = (b: BracketState, k = 0) => b.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId)[k];
const report = (b: BracketState, m: { id: string; topPlayerId?: string }, winner?: string) =>
	reportBracketMatch(b, m.id, winner ?? m.topPlayerId!, undefined, undefined, 2, 0);
const winners = (t: TournamentState) => t.brackets!.main.matches.filter((m) => m.winnerId && m.topPlayerId && m.bottomPlayerId).map((m) => `${m.id}:${m.winnerId}`).sort();

describe('carryResultsForward', () => {
	it('keeps every result entered after the undo point', () => {
		const then = fresh();
		let now = report(then, openSet(then, 0));
		now = report(now, openSet(now, 0));
		now = report(now, openSet(now, 0));
		const out = carryResultsForward(base(then), base(now));
		expect(out.kept).toBe(3);
		expect(out.lost).toEqual([]);
		expect(winners(out.state)).toEqual(winners(base(now)));
	});

	it('undoes a result fix without redoing it, and drops what only followed from the fix', () => {
		const first = openSet(fresh());
		const then = report(fresh(), first, first.topPlayerId); // the right result
		let now = report(then, first, first.bottomPlayerId); // the mistaken fix
		// Next set for the (wrong) winner, entered after the fix.
		const next = now.matches.find((m) => !m.winnerId && m.topPlayerId && m.bottomPlayerId && [m.topPlayerId, m.bottomPlayerId].includes(first.bottomPlayerId!))!;
		now = report(now, next);
		const out = carryResultsForward(base(then), base(now));
		expect(out.state.brackets!.main.matches.find((m) => m.id === first.id)!.winnerId).toBe(first.topPlayerId);
		expect(out.lost.length).toBe(1);
	});

	it('keeps a score the right way round when the restored set lists the players the other way', () => {
		const then = fresh();
		const m = openSet(then);
		const flippedThen: BracketState = { ...then, matches: then.matches.map((x) => (x.id === m.id ? { ...x, topPlayerId: x.bottomPlayerId, bottomPlayerId: x.topPlayerId } : x)) };
		const now = reportBracketMatch(then, m.id, m.topPlayerId!, undefined, undefined, 2, 1);
		const out = carryResultsForward(base(flippedThen), base(now));
		const landed = out.state.brackets!.main.matches.find((x) => x.id === m.id)!;
		expect(landed.winnerId).toBe(m.topPlayerId);
		expect(landed.bottomScore).toBe(2); // the winner now sits at the bottom
		expect(landed.topScore).toBe(1);
	});

	it('keeps Swiss results in rounds that still exist and lists the ones that do not', () => {
		const round = (n: number, winner?: string) => ({ number: n, status: 'active', matches: [{ id: `r${n}-0`, topPlayerId: 'p1', bottomPlayerId: 'p2', winnerId: winner }] });
		const then = base(fresh(), { phase: 'swiss', rounds: [round(1)] } as Partial<TournamentState>);
		const now = base(fresh(), { phase: 'swiss', rounds: [round(1, 'p2'), round(2, 'p1')] } as Partial<TournamentState>);
		const out = carryResultsForward(then, now);
		expect(out.state.rounds[0].matches[0].winnerId).toBe('p2');
		expect(out.kept).toBe(1);
		expect(out.lost).toEqual(['P1 v P2 (Swiss round 2)']);
	});

	it('brings back a wiped redemption and seats everyone main has sent since', () => {
		const ids16 = Array.from({ length: 16 }, (_, i) => `p${i + 1}`);
		const main = generateBracket('main', ids16.map((entrantId, i) => ({ entrantId, seed: i + 1 })), [], undefined, undefined, 8);
		const red = prebuildSplitRedemption(main);
		const then = base(main, { mode: 'experimental2', entrants: ids16.map((id) => ({ id, gamerTag: id })) } as Partial<TournamentState>);
		then.brackets!.redemption = red;
		// After the undo point: redemption wiped, and every main losers round 1 set played.
		let nowMain = main;
		for (const m of main.matches.filter((x) => x.round === -1 && x.topPlayerId && x.bottomPlayerId)) nowMain = report(nowMain, m);
		const now = base(nowMain, { mode: 'experimental2', entrants: then.entrants } as Partial<TournamentState>);
		now.brackets!.redemption = { ...red, matches: [], arrivals: [] };
		const out = carryResultsForward(then, now);
		expect(out.lost).toEqual([]);
		const seated = out.state.brackets!.redemption!.arrivals!.filter((a) => a.entrantId).length;
		expect(seated).toBe(main.matches.filter((x) => x.round === -1 && x.topPlayerId && x.bottomPlayerId).length);
	});

	it('puts each result back on its own set when two players meet twice', () => {
		const four = ['p1', 'p2', 'p3', 'p4'];
		const then = generateBracket('main', four.map((entrantId, i) => ({ entrantId, seed: i + 1 })), []);
		let now = then;
		// Play it out: favourites win, except p4 beats p1 the second time they meet.
		for (let g = 0; g < 20; g++) {
			const m = now.matches.find((x) => x.topPlayerId && x.bottomPlayerId && !x.winnerId);
			if (!m) break;
			const met = now.matches.some((x) => x.winnerId && x.id !== m.id && [x.topPlayerId, x.bottomPlayerId].sort().join() === [m.topPlayerId, m.bottomPlayerId].sort().join());
			const pair = [m.topPlayerId, m.bottomPlayerId];
			const winner = met && pair.includes('p1') && pair.includes('p4') ? 'p4' : pair.sort((a, b) => Number(a!.slice(1)) - Number(b!.slice(1)))[0]!;
			now = reportBracketMatch(now, m.id, winner, undefined, undefined, 2, 0);
			const done = now.matches.find((x) => x.id === m.id)!; done.reportedAt = g;
		}
		// Then a score fix on the first p1 v p4 set (same winner), entered last.
		const w1 = now.matches.find((x) => x.round === 1 && [x.topPlayerId, x.bottomPlayerId].includes('p4'))!;
		now = reportBracketMatch(now, w1.id, 'p1', undefined, undefined, 2, 1);
		now.matches.find((x) => x.id === w1.id)!.reportedAt = 99;
		const out = carryResultsForward(base(then, { entrants: four.map((id) => ({ id, gamerTag: id })) } as Partial<TournamentState>),
			base(now, { entrants: four.map((id) => ({ id, gamerTag: id })) } as Partial<TournamentState>));
		expect(out.lost).toEqual([]);
		for (const m of now.matches.filter((x) => x.winnerId && x.topPlayerId && x.bottomPlayerId)) {
			expect(out.state.brackets!.main.matches.find((x) => x.id === m.id)!.winnerId).toBe(m.winnerId);
		}
		expect(out.landed.get(`main:${w1.id}`)).toBe(`main:${w1.id}`);
	});
	it('leaves open sets on the stations players were sent to, and never two on one', () => {
		const settings = { numStations: 8, streamStation: 1 } as TournamentState['settings'];
		const then = assignBracketStations(fresh(), settings, 'main');
		let now = then;
		for (const k of [3, 0, 1]) {
			const m = openSet(now, k);
			now = reportBracketMatch(now, m.id, m.topPlayerId!, undefined, undefined, 2, 0, settings, 'main');
		}
		// The TO moved the open sets around (a stream swap, a broken setup).
		const moved = now.matches.filter((m) => !m.winnerId && m.station !== undefined);
		const shuffled = moved.map((m) => m.station!).reverse();
		now = { ...now, matches: now.matches.map((m) => { const k = moved.indexOf(m); return k < 0 ? m : { ...m, station: shuffled[k] }; }) };
		const out = carryResultsForward(base(then), base(now));
		const open = out.state.brackets!.main.matches.filter((m) => !m.winnerId && m.topPlayerId && m.bottomPlayerId);
		for (const m of open) {
			const was = now.matches.find((x) => x.id === m.id)!;
			if (was.station !== undefined && !was.winnerId) expect(m.station).toBe(was.station);
		}
		const stations = open.map((m) => m.station).filter((s) => s !== undefined);
		expect(new Set(stations).size).toBe(stations.length);
	});
	it('keeps one stream set when the stream sits in redemption', () => {
		const settings = { numStations: 8, streamStation: 1 } as TournamentState['settings'];
		const four = ['p1', 'p2', 'p3', 'p4'].map((entrantId, i) => ({ entrantId, seed: i + 1 }));
		const red = { ...generateBracket('redemption', ['p5', 'p6', 'p7', 'p8'].map((entrantId, i) => ({ entrantId, seed: i + 1 })), []) };
		const r0 = openSet(red);
		red.matches = red.matches.map((m) => (m.id === r0.id ? { ...m, station: 1, isStream: true } : m));
		const main = generateBracket('main', four, []);
		const [a, b] = [openSet(main, 0), openSet(main, 1)];
		let then = report(main, a, a.topPlayerId);
		then = report(then, b, b.topPlayerId);
		const now = report(then, a, a.bottomPlayerId); // a fix the undo takes back
		const withRed = (m: BracketState) => base(m, { settings, brackets: { main: m, redemption: red } } as Partial<TournamentState>);
		const out = carryResultsForward(withRed(then), withRed(now));
		const open = Object.values(out.state.brackets!).flatMap((x) => x!.matches.filter((m) => !m.winnerId && m.station !== undefined));
		expect(open.filter((m) => m.isStream).map((m) => m.id)).toEqual([r0.id]);
		const stations = open.map((m) => m.station);
		expect(new Set(stations).size).toBe(stations.length);
	});
});
