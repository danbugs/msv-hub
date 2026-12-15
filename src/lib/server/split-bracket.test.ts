/**
 * Split-start brackets (some seeds start in losers) must have the same shape as the
 * bracket StartGG builds for the same split, because results are reported to StartGG
 * by player pair: if the hub pairs two players StartGG doesn't, the report has nowhere
 * to go.
 *
 * The fixtures are StartGG's own preview brackets, captured from the test tournament
 * for a range of sizes and splits.
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	generateBracket, reportBracketMatch, computeBracketRecords,
	isSplitRedemptionReady, generateSplitRedemption, prebuildSplitRedemption, seatSplitRedemptionArrivals, isAwaitingArrivals,
	seatByGroup, orderLosersStartByRecord
} from './swiss';
import { computeWaves, dependencyRoundOrder } from '$lib/waves';
import type { BracketState } from '$lib/types/tournament';

const FIXTURE_DIRS = [
	path.resolve(import.meta.dirname, 'test-fixtures/split-layouts'),
	...(process.env.SPLIT_LAYOUT_DIR ? [process.env.SPLIT_LAYOUT_DIR] : [])
];

type Slot = { type: 'seed'; rank: number } | { type: 'bye' } | { type: 'set'; id: string; cond: string };
type Layout = { N: number; W: number; sets: { id: string; text: string; slots: [Slot, Slot] }[] };

const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const key = (a: string, b: string) => hash([a, b].sort().join('|'));

/** Shape of a bracket as a set of playable matches, each named by who can end up in it. */
function shapeOfLayout(layout: Layout): { final: string | null; matches: Set<string>; firstRound: string[] } {
	const byId = new Map(layout.sets.map((s) => [s.id, s]));
	const matches = new Set<string>();
	const firstRound: string[] = [];
	const memo = new Map<string, { w: string | null; l: string | null }>();
	function resolve(id: string): { w: string | null; l: string | null } {
		const hit = memo.get(id);
		if (hit) return hit;
		const set = byId.get(id)!;
		const ins = set.slots.map((sl) => {
			if (sl.type === 'seed') return `s${sl.rank}`;
			if (sl.type === 'bye') return null;
			const r = resolve(sl.id);
			return sl.cond === 'loser' ? r.l : r.w;
		}).filter((x): x is string => x !== null);
		let out: { w: string | null; l: string | null };
		if (ins.length === 2) {
			const k = key(ins[0], ins[1]);
			matches.add(k);
			if (ins.every((i) => i.startsWith('s'))) firstRound.push([...ins].sort().join(' v '));
			out = { w: `W${k}`, l: `L${k}` };
		} else out = { w: ins[0] ?? null, l: null };
		memo.set(id, out);
		return out;
	}
	const gf = layout.sets.find((s) => s.text === 'Grand Final')!;
	for (const s of layout.sets) if (s.text !== 'Grand Final Reset') resolve(s.id);
	return { final: resolve(gf.id).w, matches, firstRound: firstRound.sort() };
}

function shapeOfBracket(b: BracketState): { final: string | null; matches: Set<string>; firstRound: string[] } {
	const seedOf = new Map(b.players.map((p) => [p.entrantId, p.seed]));
	const matches = new Set<string>();
	const firstRound: string[] = [];
	const memo = new Map<string, { w: string | null; l: string | null }>();
	function resolve(id: string): { w: string | null; l: string | null } {
		const hit = memo.get(id);
		if (hit) return hit;
		const m = b.matches.find((x) => x.id === id)!;
		const ins: string[] = [];
		for (const pid of [m.topPlayerId, m.bottomPlayerId]) if (pid) ins.push(`s${seedOf.get(pid)}`);
		for (const f of b.matches) {
			if (f.winnerId) continue;
			if (f.winnerNextMatchId === id) { const r = resolve(f.id).w; if (r) ins.push(r); }
			if (f.loserNextMatchId === id) { const r = resolve(f.id).l; if (r) ins.push(r); }
		}
		let out: { w: string | null; l: string | null };
		if (ins.length === 2) {
			const k = key(ins[0], ins[1]);
			matches.add(k);
			if (ins.every((i) => i.startsWith('s'))) firstRound.push([...ins].sort().join(' v '));
			out = { w: `W${k}`, l: `L${k}` };
		} else {
			expect(ins.length).toBeLessThan(2);
			out = { w: ins[0] ?? null, l: null };
		}
		memo.set(id, out);
		return out;
	}
	for (const m of b.matches) if (!m.winnerId) resolve(m.id);
	const gf = b.matches.find((m) => m.id.includes('-GF-'))!;
	return { final: resolve(gf.id).w, matches, firstRound: firstRound.sort() };
}

function makeBracket(n: number, winners: number): BracketState {
	const players = Array.from({ length: n }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
	return generateBracket('main', players, [], undefined, undefined, winners);
}

/** Play a bracket to the end; `pick` chooses the winner of each match. */
function playOut(b: BracketState, pick: (top: string, bottom: string) => string, onReport?: (b: BracketState) => void): BracketState {
	for (let guard = 0; guard < 1000; guard++) {
		const m = b.matches.find((x) => x.topPlayerId && x.bottomPlayerId && !x.winnerId);
		if (!m) return b;
		b = reportBracketMatch(b, m.id, pick(m.topPlayerId!, m.bottomPlayerId!));
		onReport?.(b);
	}
	throw new Error('bracket did not finish');
}

const layouts: Layout[] = FIXTURE_DIRS.flatMap((dir) =>
	fs.existsSync(dir)
		? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Layout)
		: []
).sort((a, b) => a.N - b.N || a.W - b.W);

describe('bracket shape matches StartGG', () => {
	it('has fixtures', () => expect(layouts.length).toBeGreaterThan(0));

	for (const layout of layouts) {
		it(`${layout.N} players, ${layout.W} in winners`, () => {
			const theirs = shapeOfLayout(layout);
			const ours = shapeOfBracket(makeBracket(layout.N, layout.W));
			expect(theirs.final).not.toBeNull();
			expect(ours.firstRound).toEqual(theirs.firstRound);
			expect(ours.matches.size).toBe(theirs.matches.size);
			expect(ours.final).toBe(theirs.final);
		});
	}
});

/** Small deterministic RNG so a failing play-through can be reproduced. */
function rng(seed: number) {
	let x = seed >>> 0 || 1;
	return () => {
		x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
		return x / 0xffffffff;
	};
}
const favourite = (top: string, bottom: string) => (Number(top.slice(1)) < Number(bottom.slice(1)) ? top : bottom);

describe('split-start bracket', () => {
	for (let n = 8; n <= 40; n++) {
		const winners = Math.ceil(n / 2);
		it(`${n} players: bottom half is out after one loss, top half after two`, () => {
			for (const seed of [1, 2, 3]) {
				const rand = rng(n * 100 + seed);
				const start = makeBracket(n, winners);
				expect(start.winnersCount).toBe(winners);
				// Nobody has a result before a set is played.
				expect(computeBracketRecords(start.matches).size).toBe(0);
				const b = playOut(start, (t, bt) => (rand() < 0.5 ? t : bt));
				expect(b.matches.filter((m) => !m.winnerId && (m.topPlayerId || m.bottomPlayerId))).toEqual([]);
				const records = computeBracketRecords(b.matches);
				const gf = [...b.matches].reverse().find((m) => m.id.includes('-GF') && m.winnerId)!;
				for (let i = 1; i <= n; i++) {
					const id = `p${i}`;
					if (id === gf.winnerId) continue;
					expect(records.get(id)?.losses, `${id} losses`).toBe(i <= winners ? 2 : 1);
				}
			}
		});
	}

	it('does not open with a set two players just played in Swiss', () => {
		const players = Array.from({ length: 24 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		const firstSets = (b: BracketState) =>
			b.matches.filter((m) => !m.winnerId && m.topPlayerId && m.bottomPlayerId).map((m) => [m.topPlayerId!, m.bottomPlayerId!].sort().join(' v '));
		// 8 v 9 opens winners and 13 v 23 opens losers in the plain layout.
		expect(firstSets(makeBracket(24, 12))).toEqual(expect.arrayContaining(['p8 v p9', 'p13 v p23']));
		const last = new Map([['p8', 'p9'], ['p9', 'p8'], ['p13', 'p23'], ['p23', 'p13']]);
		const b = generateBracket('main', players, [], undefined, last, 12);
		expect(firstSets(b)).not.toContain('p8 v p9');
		expect(firstSets(b)).not.toContain('p13 v p23');
		// Nobody changes side: the top twelve of the standings are still the winners-side starters.
		const top = b.players.filter((p) => p.seed <= 12).map((p) => Number(p.entrantId.slice(1)));
		expect(top.every((n) => n <= 12)).toBe(true);
		expect(b.winnersCount).toBe(12);
		// And it stays a bracket StartGG can mirror: same shape as the plain 24/12 layout.
		expect(shapeOfBracket(b).final).toBe(shapeOfBracket(makeBracket(24, 12)).final);
	});

	it('avoids rematches from any Swiss round and moves nobody more than three seeds', () => {
		const players = Array.from({ length: 32 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		const firstSets = (b: BracketState) =>
			b.matches.filter((m) => !m.winnerId && m.topPlayerId && m.bottomPlayerId).map((m) => [m.topPlayerId!, m.bottomPlayerId!].sort().join(' v '));
		const plain = firstSets(makeBracket(32, 16));
		// Opponents as sets (every Swiss round), like #160's main: two of the plain opening sets.
		const [a, b] = [plain[0], plain[plain.length - 1]].map((x) => x.split(' v '));
		const met = new Map<string, Set<string>>();
		const meet = (x: string, y: string) => {
			for (const [p, q] of [[x, y], [y, x]]) { if (!met.has(p)) met.set(p, new Set()); met.get(p)!.add(q); }
		};
		meet(a[0], a[1]);
		meet(b[0], b[1]);
		const out = generateBracket('main', players, [], undefined, met, 16);
		expect(firstSets(out)).not.toContain(plain[0]);
		expect(firstSets(out)).not.toContain(plain[plain.length - 1]);
		for (const p of out.players) expect(Math.abs(p.seed - Number(p.entrantId.slice(1)))).toBeLessThanOrEqual(3);
	});

	it('a bracket without a split start also moves nobody more than three seeds to dodge a rematch', () => {
		const players = Array.from({ length: 16 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		// Seed 9 met seeds 8, 10, 11 and 12 in Swiss: the near swaps are rematches too, and the
		// only clean one is far away. It must stay a rematch rather than send 9 across the bracket.
		const met = new Map<string, Set<string>>();
		const meet = (x: string, y: string) => {
			for (const [p, q] of [[x, y], [y, x]]) { if (!met.has(p)) met.set(p, new Set()); met.get(p)!.add(q); }
		};
		for (const o of ['p8', 'p10', 'p11', 'p12', 'p13']) meet('p9', o);
		for (const o of ['p10', 'p11', 'p12', 'p13']) meet('p8', o);
		const out = generateBracket('main', players, [], undefined, met);
		for (const p of out.players) expect(Math.abs(p.seed - Number(p.entrantId.slice(1)))).toBeLessThanOrEqual(3);
	});

	it('arranges redemption seats so the likely arrivals do not open against a Swiss opponent', () => {
		const main = makeBracket(32, 16);
		const byId = new Map(main.matches.map((m) => [m.id, m]));
		const seedNum = (id: string) => Number(id.slice(1));
		// Sets fed by main losers round 2 have no players yet: nothing to compare there.
		const worse = (fromMatchId: string) => {
			const m = byId.get(fromMatchId)!;
			if (!m.topPlayerId || !m.bottomPlayerId) return '?';
			return seedNum(m.topPlayerId) > seedNum(m.bottomPlayerId) ? m.topPlayerId : m.bottomPlayerId;
		};
		const openingArrivals = (red: BracketState) => {
			const from = new Map(red.arrivals!.map((a) => [a.seed, a.fromMatchId]));
			return red.matches
				.filter((m) => m.topPendingSeed && m.bottomPendingSeed)
				.map((m) => [worse(from.get(m.topPendingSeed!)!), worse(from.get(m.bottomPendingSeed!)!)].sort().join(' v '));
		};
		// Make the first opening pair of likely arrivals a Swiss rematch.
		const plain = openingArrivals(prebuildSplitRedemption(main));
		const [a, b] = plain.find((x) => !x.includes('?'))!.split(' v ');
		const met = new Map([[a, new Set([b])], [b, new Set([a])]]);
		const red = prebuildSplitRedemption(main, met);
		expect(openingArrivals(red)).not.toContain(`${a} v ${b}`);
		// Same seats and sides: only which main set feeds which seed changed.
		expect(red.arrivals!.map((x) => x.seed)).toEqual(prebuildSplitRedemption(main).arrivals!.map((x) => x.seed));
		expect(new Set(red.arrivals!.map((x) => x.fromMatchId))).toEqual(new Set(prebuildSplitRedemption(main).arrivals!.map((x) => x.fromMatchId)));
	});

	it('seatByGroup pairs inside a group, floats an odd player down, and avoids a clash', () => {
		// a b c (2 wins), d e f g h (1 win); b and c met before.
		const wins: Record<string, number> = { a: 2, b: 2, c: 2, d: 1, e: 1, f: 1, g: 1, h: 1 };
		const met = new Set(['a:c', 'c:a']);
		const seats = seatByGroup(Object.keys(wins), (x) => wins[x], (x, y) => met.has(`${x}:${y}`),
			[[1, 8], [2, 7], [3, 6], [4, 5]], []);
		const pairOf = (x: string) => {
			const s = seats.get(x)!;
			return [...seats].find(([y, t]) => y !== x && t === 9 - s)![0];
		};
		expect(pairOf('a')).toBe('b'); // a would fold onto c, but they met
		expect(wins[pairOf('c')]).toBe(1); // c floats down to the best one-win player
		expect(pairOf('c')).toBe('d');
		expect(new Set(seats.values()).size).toBe(8);
	});

	it('a split start opens the losers side record against record, and keeps the sides', () => {
		const players = Array.from({ length: 32 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		// Standings 17-28 went 1-2, 29-32 went 0-3.
		const wins = new Map(players.map((p) => [p.entrantId, p.seed <= 4 ? 3 : p.seed <= 16 ? 2 : p.seed <= 28 ? 1 : 0]));
		const order = orderLosersStartByRecord(players, 16, wins, new Map());
		expect(order.map((p) => p.seed)).toEqual(players.map((p) => p.seed));
		for (const p of order) expect(p.seed <= 16).toBe(Number(p.entrantId.slice(1)) <= 16);
		const b = generateBracket('main', order, [], undefined, undefined, 16);
		const l1 = b.matches.filter((m) => m.round === -1 && m.topPlayerId && m.bottomPlayerId);
		expect(l1).toHaveLength(8);
		for (const m of l1) expect(wins.get(m.topPlayerId!)).toBe(wins.get(m.bottomPlayerId!));
		// Redemption's losers side then opens 0-4 v 0-4 and 1-3 v 1-3 (likely arrivals).
		const red = prebuildSplitRedemption(b, new Map(), wins);
		const byId = new Map(b.matches.map((m) => [m.id, m]));
		const from = new Map(red.arrivals!.map((a) => [a.seed, a.fromMatchId]));
		const recordOf = (seed: number) => { const m = byId.get(from.get(seed)!)!; return m.round === -1 ? wins.get(m.topPlayerId!) : undefined; };
		const openers = red.matches.filter((m) => m.topPendingSeed && m.bottomPendingSeed).map((m) => [recordOf(m.topPendingSeed!), recordOf(m.bottomPendingSeed!)]);
		const fromLosers = openers.filter(([x, y]) => x !== undefined && y !== undefined);
		expect(fromLosers.length).toBeGreaterThan(0);
		for (const [x, y] of fromLosers) expect(x).toBe(y);
	});

	it('24 players: redemption takes the 12 early exits, later exits in winners', () => {
		let b = makeBracket(24, 12);
		expect(b.redemptionCutoffRound).toBe(-2);
		const firstLosers = b.matches.filter((m) => m.round === -1);
		expect(firstLosers.length).toBe(8);
		expect(isSplitRedemptionReady(b)).toBe(false);
		let readyAfter = 0;
		b = playOut(b, favourite, (now) => { if (!readyAfter && isSplitRedemptionReady(now)) readyAfter = now.matches.filter((m) => m.winnerId && m.topPlayerId && m.bottomPlayerId).length; });
		expect(readyAfter).toBeGreaterThan(0);
		const red = generateSplitRedemption(b);
		expect(red.players.length).toBe(12);
		expect(red.winnersCount).toBe(4);
		// Top four redemption seeds are the players who won a set before going out.
		const records = computeBracketRecords(b.matches);
		expect(red.players.slice(0, 4).every((p) => records.get(p.entrantId)!.wins === 1)).toBe(true);
		expect(red.players.slice(4).every((p) => records.get(p.entrantId)!.wins === 0)).toBe(true);
		const done = playOut(red, favourite);
		expect(done.matches.filter((m) => !m.winnerId && (m.topPlayerId || m.bottomPlayerId))).toEqual([]);
	});

	it('32 players: redemption takes 16, split 8 and 8', () => {
		const b = playOut(makeBracket(32, 16), favourite);
		expect(b.redemptionCutoffRound).toBe(-2);
		const red = generateSplitRedemption(b);
		expect(red.players.length).toBe(16);
		expect(red.winnersCount).toBe(8);
	});

	it('redemption at every size: losers round 1 exits in losers, round 2 exits in winners, nobody later', () => {
		const table: string[] = [];
		for (let n = 16; n <= 40; n++) {
			const winners = Math.ceil(n / 2);
			const start = makeBracket(n, winners);
			expect(start.redemptionCutoffRound, `n=${n}`).toBe(-2);
			// Size and sides don't depend on results: every run at a size gives the same.
			let fromRound1 = -1, fromRound2 = -1;
			for (const seed of [1, 2, 3, 4]) {
				const rand = rng(n * 10 + seed);
				const where = `n=${n} run ${seed}`;
				let atReady: BracketState | undefined;
				let roundsPlayedAtReady = 0;
				const b = playOut(start, (t, bt) => (rand() < 0.5 ? t : bt), (now) => {
					if (atReady || !isSplitRedemptionReady(now)) return;
					atReady = generateSplitRedemption(now);
					roundsPlayedAtReady = Math.max(...now.matches.filter((m) => m.round < 0 && m.winnerId && m.topPlayerId && m.bottomPlayerId).map((m) => -m.round));
				});
				const red = generateSplitRedemption(b);
				// Built the moment it's ready, it already has everyone it will ever have.
				expect(atReady?.players, where).toEqual(red.players);
				expect(roundsPlayedAtReady, where).toBe(2);
				if (fromRound1 < 0) {
					fromRound2 = red.winnersCount ?? 0;
					fromRound1 = red.players.length - fromRound2;
					table.push(`${n}: ${fromRound1 + fromRound2} (${fromRound2}W/${fromRound1}L)`);
				}
				expect(red.players.length, where).toBe(fromRound1 + fromRound2);
				expect(red.winnersCount ?? 0, where).toBe(fromRound2);
				expect(red.players.length, where).toBeLessThanOrEqual(Math.ceil(n / 2));
				const outIn = new Map<string, number>();
				for (const m of b.matches) {
					if (m.round >= 0 || !m.winnerId || !m.topPlayerId || !m.bottomPlayerId) continue;
					outIn.set(m.winnerId === m.topPlayerId ? m.bottomPlayerId : m.topPlayerId, -m.round);
				}
				for (const p of red.players) expect(outIn.get(p.entrantId), `${p.entrantId} ${where}`).toBe(p.seed <= fromRound2 ? 2 : 1);
				const done = playOut(red, (t, bt) => (rand() < 0.5 ? t : bt));
				expect(done.matches.filter((m) => !m.winnerId && (m.topPlayerId || m.bottomPlayerId)), where).toEqual([]);
			}
		}
		if (process.env.SHOW_REDEMPTION_SIZES) console.log('SIZES ' + table.join(' | '));
	});

	it('31 players: redemption is 15, built as soon as losers round 2 is done', () => {
		let roundsPlayed = 0;
		const b = playOut(makeBracket(31, 16), favourite, (now) => {
			if (!roundsPlayed && isSplitRedemptionReady(now)) {
				roundsPlayed = Math.max(...now.matches.filter((m) => m.round < 0 && m.winnerId && m.topPlayerId && m.bottomPlayerId).map((m) => -m.round));
			}
		});
		expect(roundsPlayed).toBe(2);
		const red = generateSplitRedemption(b);
		expect(red.players.length).toBe(15);
		expect(red.winnersCount).toBe(8);
	});
});

describe('redemption filled as players go out of main', () => {
	const strip = (b: BracketState) => b.matches.map(({ station, isStream, reportedAt, calledAt, ...m }) => m);

	for (const n of [16, 20, 24, 25, 26, 27, 28, 29, 30, 31, 32, 36, 40]) {
		it(`${n} players: seated set by set, same bracket as building it at the end`, () => {
			for (const seed of [1, 2, 3]) {
				const rand = rng(n * 31 + seed);
				let main = makeBracket(n, Math.ceil(n / 2));
				let red = prebuildSplitRedemption(main);
				const size = red.arrivals!.length;
				expect(red.players).toEqual([]);
				expect(isAwaitingArrivals(red)).toBe(true);
				// Nothing is playable and nobody has a bye before anyone arrives.
				expect(red.matches.filter((m) => m.winnerId || m.topPlayerId || m.bottomPlayerId)).toEqual([]);

				let earlySets = 0;
				for (let guard = 0; guard < 2000; guard++) {
					// Any open set in either bracket, in random order: the two run side by side.
					const open: ['main' | 'red', string, string, string][] = [
						...main.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId).map((m) => ['main', m.id, m.topPlayerId!, m.bottomPlayerId!] as ['main', string, string, string]),
						...red.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId).map((m) => ['red', m.id, m.topPlayerId!, m.bottomPlayerId!] as ['red', string, string, string])
					];
					if (!open.length) break;
					const [which, id, top, bottom] = open[Math.floor(rand() * open.length)];
					const winner = rand() < 0.5 ? top : bottom;
					if (which === 'main') {
						main = reportBracketMatch(main, id, winner);
						red = seatSplitRedemptionArrivals(main, red).bracket;
					} else {
						if (isAwaitingArrivals(red)) earlySets++;
						red = reportBracketMatch(red, id, winner);
					}
					// A seat still held is never treated as a bye.
					for (const m of red.matches) {
						if (m.winnerId && !(m.topPlayerId && m.bottomPlayerId)) {
							expect(m.topPendingSeed ?? m.bottomPendingSeed, `${m.id} n=${n}`).toBeUndefined();
						}
					}
				}
				expect(isAwaitingArrivals(red)).toBe(false);
				expect(red.players.length).toBe(size);
				expect(red.matches.filter((m) => !m.winnerId && (m.topPlayerId || m.bottomPlayerId))).toEqual([]);
				if (n >= 29) expect(earlySets, `early sets n=${n} run ${seed}`).toBeGreaterThan(0);

				// Same players in the same seeds as building it in one go once main's early rounds are done.
				const atOnce = generateSplitRedemption(main);
				expect(red.players).toEqual(atOnce.players);
				expect(red.winnersCount).toBe(atOnce.winnersCount);
				// And the same bracket StartGG will lay out for those seeds: an ordinary generated bracket.
				const plain = generateBracket('redemption', atOnce.players, [], undefined, undefined, atOnce.winnersCount);
				expect(strip(atOnce)).toEqual(strip(plain));
			}
		});
	}

	it('seating is safe to repeat and a corrected main result swaps the player', () => {
		let main = makeBracket(32, 16);
		let red = prebuildSplitRedemption(main);
		const first = main.matches.find((m) => m.round === -1 && m.topPlayerId && m.bottomPlayerId)!;
		main = reportBracketMatch(main, first.id, first.topPlayerId!);
		const once = seatSplitRedemptionArrivals(main, red);
		expect(once.seated).toBe(1);
		expect(once.bracket.players.map((p) => p.entrantId)).toEqual([first.bottomPlayerId]);
		const twice = seatSplitRedemptionArrivals(main, once.bracket);
		expect(twice.seated).toBe(0);
		expect(twice.bracket).toBe(once.bracket);
		// The result was entered the wrong way round.
		main = reportBracketMatch(main, first.id, first.bottomPlayerId!);
		red = seatSplitRedemptionArrivals(main, once.bracket).bracket;
		expect(red.players.map((p) => p.entrantId)).toEqual([first.topPlayerId]);
		expect(red.matches.some((m) => m.topPlayerId === first.bottomPlayerId || m.bottomPlayerId === first.bottomPlayerId)).toBe(false);
	});
});

describe('split-start waves', () => {
	const sizes = (b: BracketState) => dependencyRoundOrder(b.matches).map((g) => g.length);

	it('24 players: nine rounds, half of losers round 1 waits for winners round 1', () => {
		expect(sizes(makeBracket(24, 12))).toEqual([8, 8, 6, 5, 2, 2, 1, 1, 1]);
	});

	it('32 players: nine rounds, losers round 1 runs alongside winners round 1', () => {
		expect(sizes(makeBracket(32, 16))).toEqual([16, 12, 6, 5, 2, 2, 1, 1, 1]);
	});

	it('redemption joins after the cutoff round and ends with main', () => {
		for (const [n, startsAfter] of [[24, 3], [32, 2]] as const) {
			const main = playOut(makeBracket(n, n / 2), favourite);
			const red = generateSplitRedemption(main);
			const waves = computeWaves(main, red, 'experimental2', 64);
			const wave = (b: BracketState, pick: 'min' | 'max') => {
				const ws = b.matches.map((m) => waves.get(m.id)?.wave).filter((w): w is number => w !== undefined);
				return pick === 'min' ? Math.min(...ws) : Math.max(...ws);
			};
			expect(wave(red, 'min')).toBe(startsAfter + 1);
			expect(wave(red, 'max')).toBe(wave(main, 'max'));
		}
	});
});
