import { describe, it, expect } from 'vitest';
import { finishedBracketRounds, swissRoundFinish, formatRoundFinish, formatDuration, formatVancouverTime, staleCalledSets, formatStaleSets } from './round-timing';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { generateBracket, reportBracketMatch, prebuildSplitRedemption, seatSplitRedemptionArrivals } from '$lib/server/swiss';
import type { BracketState, TournamentState } from '$lib/types/tournament';

const at = (iso: string) => new Date(iso).getTime();
const base = (brackets: TournamentState['brackets']): TournamentState => ({
	slug: 't', name: 't', phase: 'brackets', entrants: Array.from({ length: 64 }, (_, i) => ({ id: `p${i + 1}`, gamerTag: `Tag${i + 1}` })), rounds: [], currentRound: 3,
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
		expect(formatRoundFinish(first, at('2026-12-08T01:00:00Z'))).toBe('⏱️ **Main WR1** done at 7:14 PM · took 14 min · 2 sets · last in: Tag2 v Tag3 · 1 h 14 min since the start');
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
		expect(formatRoundFinish(swissRoundFinish(t, 1)!, at('2026-12-08T01:04:00Z'))).toBe('⏱️ **Swiss R1** done at 6:28 PM · took 24 min · 2 sets · last in: Tag3 v Tag4 · 24 min since the start');
	});

	it('formats durations and the Vancouver clock', () => {
		expect(formatDuration(65 * 60000)).toBe('1 h 5 min');
		expect(formatDuration(120 * 60000)).toBe('2 h');
		expect(formatVancouverTime(at('2026-12-08T07:05:00Z'))).toBe('12:05 AM');
		expect(formatVancouverTime(at('2026-12-08T19:00:00Z'))).toBe('12:00 PM');
	});
});

describe('slowest set and sets with no result', () => {
	const T0 = at('2026-12-08T03:00:00Z');
	const min = (n: number) => T0 + n * 60000;
	const entrants = Array.from({ length: 8 }, (_, i) => ({ id: `p${i + 1}`, gamerTag: `Tag${i + 1}` }));
	const night = (main: BracketState): TournamentState => ({ ...base({ main }), entrants } as unknown as TournamentState);
	const fresh = () => generateBracket('main', entrants.map((e, i) => ({ entrantId: e.id, seed: i + 1 })), []);
	const wr1 = (b: BracketState) => b.matches.filter((m) => m.round === 1);

	it('names the set that took longest in a round of several sets', () => {
		let b = fresh();
		const lengths = [9, 31, 12, 14];
		wr1(b).forEach((m, i) => { b = reportBracketMatch(b, m.id, m.topPlayerId!); });
		b = { ...b, matches: b.matches.map((m) => { const i = wr1(b).findIndex((x) => x.id === m.id); return i < 0 ? m : { ...m, reportedAt: at('2026-12-08T02:00:00Z') + lengths[i] * 60000 }; }) };
		const finish = finishedBracketRounds(night(b), 'main').find((f) => f.label === 'Main WR1')!;
		const slow = wr1(b)[1];
		expect(finish.slowest).toEqual({ players: `Tag${slow.topPlayerId!.slice(1)} v Tag${slow.bottomPlayerId!.slice(1)}`, ms: 31 * 60000 });
		// That set ran the length of the round, so it is named as the last one in.
		expect(formatRoundFinish(finish)).toContain(`took 31 min · 4 sets · last in: ${finish.slowest!.players}`);
		// A round whose sets start at different times gets the set's own length.
		expect(formatRoundFinish({ ...finish, startedAt: finish.startedAt! - 20 * 60000 })).toContain(`slowest: ${finish.slowest!.players} (31 min)`);
	});

	it('says nothing about a slowest set in a round of one', () => {
		const finish = { key: 'k', label: 'Main Grand Final', sets: 1, startedAt: T0, finishedAt: min(20) };
		expect(formatRoundFinish(finish)).not.toContain('slowest');
	});

	it('finds a called set only once it has waited long enough', () => {
		let b = fresh();
		const [a, c] = wr1(b);
		b = { ...b, matches: b.matches.map((m) => (m.id === a.id ? { ...m, calledAt: T0, station: 3 } : m.id === c.id ? { ...m, calledAt: min(10) } : m)) };
		expect(staleCalledSets(night(b), min(14))).toEqual([]);
		const stale = staleCalledSets(night(b), min(16));
		expect(stale.map((s) => s.label)).toEqual(['Main WR1']);
		expect(stale[0]).toMatchObject({ station: 3, minutes: 16, key: `main:${a.id}:${T0}` });
		expect(formatStaleSets(stale)).toBe(`⏳ No result yet for this set:\n• **Main WR1** · ${stale[0].players} · station 3 · called 16 min ago`);
		expect(staleCalledSets(night(b), min(26))).toHaveLength(2);
		// An unfinished night is not nudged about for the rest of the week.
		expect(staleCalledSets(night(b), min(60 * 24))).toEqual([]);
	});

	it('ignores sets that are reported, not called, or missing a player', () => {
		let b = fresh();
		const [a, c] = wr1(b);
		b = { ...b, matches: b.matches.map((m) => (m.id === a.id || m.round === 2 ? { ...m, calledAt: T0 } : m)) };
		b = reportBracketMatch(b, a.id, a.topPlayerId!);
		// a is reported; c was never called; round 2 sets were "called" but nobody is in both seats.
		expect(staleCalledSets(night(b), min(60))).toEqual([]);
		void c;
	});

	it('gives the finals longer, and is quiet outside the bracket phase', () => {
		let b = fresh();
		for (let guard = 0; guard < 40; guard++) {
			const next = b.matches.find((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId && !/GF/.test(m.id));
			if (!next) break;
			b = reportBracketMatch(b, next.id, next.topPlayerId!);
		}
		const gf = b.matches.find((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId)!;
		b = { ...b, matches: b.matches.map((m) => (m.id === gf.id ? { ...m, calledAt: T0 } : m)) };
		expect(staleCalledSets(night(b), min(20))).toEqual([]);
		expect(staleCalledSets(night(b), min(25)).map((s) => s.label)).toEqual(['Main Grand Final']);
		expect(staleCalledSets({ ...night(b), phase: 'completed' } as TournamentState, min(90))).toEqual([]);
	});

	const saved = `${homedir()}/repos/presentations-docs/reviews/msv-159-night/data/final.json`;
	it.skipIf(!existsSync(saved))('replays #159: every nudge is for a set that really waited', () => {
		const raw = JSON.parse(readFileSync(saved, 'utf8'));
		const done: TournamentState = raw.tournament ?? raw;
		const all = (['main', 'redemption'] as const).flatMap((n) => done.brackets?.[n]?.matches ?? []);
		const times = all.flatMap((m) => [m.calledAt, m.reportedAt]).filter((t): t is number => typeof t === 'number');
		const nudged = new Map<string, number>();
		for (let now = Math.min(...times); now <= Math.max(...times); now += 5 * 60000) {
			// The night as it stood at `now`: later results and later calls have not happened yet.
			const then = { ...done, phase: 'brackets', brackets: Object.fromEntries((['main', 'redemption'] as const).map((n) => [n, { ...done.brackets![n]!, matches: done.brackets![n]!.matches.map((m) => ({ ...m, winnerId: (m.reportedAt ?? Infinity) <= now ? m.winnerId : undefined, calledAt: (m.calledAt ?? Infinity) <= now ? m.calledAt : undefined })) }])) } as unknown as TournamentState;
			for (const s of staleCalledSets(then, now)) if (!nudged.has(s.key)) nudged.set(s.key, s.minutes);
		}
		for (const [key, minutes] of nudged) {
			const m = all.find((x) => key === `${x.id.split('-')[0]}:${x.id}:${x.calledAt}`)!;
			expect(m, key).toBeTruthy();
			expect((m.reportedAt! - m.calledAt!) / 60000).toBeGreaterThanOrEqual(15);
			expect(minutes).toBeGreaterThanOrEqual(15);
		}
		console.log(`#159 replay: ${nudged.size} nudges`, [...nudged.keys()].map((k) => k.split(':')[1]).join(', '));
		expect(nudged.size).toBeGreaterThan(0);
		expect(nudged.size).toBeLessThan(all.length / 2);
	});
});
