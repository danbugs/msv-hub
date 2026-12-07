import { describe, it, expect } from 'vitest';
import { bracketRoundFinish, swissRoundFinish, formatRoundFinish, formatDuration, formatVancouverTime } from './round-timing';
import { generateBracket, reportBracketMatch, prebuildSplitRedemption, seatSplitRedemptionArrivals } from '$lib/server/swiss';
import type { BracketState, TournamentState } from '$lib/types/tournament';

const at = (iso: string) => new Date(iso).getTime();
const base = (brackets: TournamentState['brackets']): TournamentState => ({
	slug: 't', name: 't', phase: 'brackets', entrants: [], rounds: [], currentRound: 3,
	settings: { numRounds: 3, numStations: 16, streamStation: 16 }, createdAt: 0, updatedAt: 0,
	phaseTimestamps: { swissStartedAt: at('2026-12-08T01:00:00Z'), bracketsStartedAt: at('2026-12-08T02:00:00Z') },
	brackets
} as unknown as TournamentState);

describe('round finish detection', () => {
	it('22 players: every round of main and redemption is announced once, on the result that completes it', () => {
		const players = Array.from({ length: 22 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		let main: BracketState = generateBracket('main', players, [], undefined, undefined, 11);
		let red: BracketState = prebuildSplitRedemption(main);
		const announced: string[] = [];
		let x = 99; const rand = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0xffffffff; };
		for (let guard = 0; guard < 500; guard++) {
			const open = [
				...main.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId).map((m) => ['main', m] as const),
				...red.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId).map((m) => ['redemption', m] as const)
			];
			if (!open.length) break;
			const [which, m] = open[Math.floor(rand() * open.length)];
			const winner = rand() < 0.5 ? m.topPlayerId! : m.bottomPlayerId!;
			if (which === 'main') { main = reportBracketMatch(main, m.id, winner); red = seatSplitRedemptionArrivals(main, red).bracket; }
			else red = reportBracketMatch(red, m.id, winner);
			const t = base({ main, redemption: red });
			const finish = bracketRoundFinish(t, which, m.id);
			const stillOpen = (which === 'main' ? main : red).matches.some((q) => q.round === m.round && q.id.includes('-GFR-') === m.id.includes('-GFR-') && q.topPlayerId && q.bottomPlayerId && !q.winnerId);
			if (stillOpen) expect(finish, `${which} ${m.id}`).toBeNull();
			if (finish) {
				// The dashboard posts once per key; here a key must never come up for an unfinished round.
				if (!announced.includes(finish.key)) announced.push(finish.key);
				expect(finish.sets).toBeGreaterThan(0);
			}
		}
		const labels = announced.map((k) => k.split(':').slice(0, 2).join(':'));
		// Main at 22: four winners rounds, seven losers rounds, the grand final (and maybe a reset).
		for (const k of ['main:W1', 'main:W2', 'main:W3', 'main:W4', 'main:W5', 'main:L1', 'main:L7', 'redemption:W1', 'redemption:L1']) expect(labels, k).toContain(k);
		expect(new Set(labels).size).toBe(labels.length);
	});

	it('a redemption round is not done while a seat in it is still held for someone in main', () => {
		const players = Array.from({ length: 32 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		let main: BracketState = generateBracket('main', players, [], undefined, undefined, 16);
		let red: BracketState = prebuildSplitRedemption(main);
		// Play main losers round 1 except one set, then the redemption sets that are ready.
		const l1 = main.matches.filter((m) => m.round === -1 && m.topPlayerId && m.bottomPlayerId);
		for (const m of l1.slice(0, -1)) { main = reportBracketMatch(main, m.id, m.topPlayerId!); red = seatSplitRedemptionArrivals(main, red).bracket; }
		let last = '';
		for (let guard = 0; guard < 20; guard++) {
			const m = red.matches.find((q) => q.round === -1 && q.topPlayerId && q.bottomPlayerId && !q.winnerId);
			if (!m) break;
			red = reportBracketMatch(red, m.id, m.topPlayerId!); last = m.id;
		}
		expect(last).not.toBe('');
		expect(bracketRoundFinish(base({ main, redemption: red }), 'redemption', last)).toBeNull();
	});

	it('names the finals, and measures a round from when it could first be played', () => {
		const players = Array.from({ length: 4 }, (_, i) => ({ entrantId: `p${i + 1}`, seed: i + 1 }));
		let b: BracketState = generateBracket('main', players, []);
		const stamp = (id: string, iso: string) => { b = { ...b, matches: b.matches.map((m) => (m.id === id ? { ...m, reportedAt: at(iso) } : m)) }; };
		const w1 = b.matches.filter((m) => m.round === 1);
		b = reportBracketMatch(b, w1[0].id, w1[0].topPlayerId!); stamp(w1[0].id, '2026-12-08T02:10:00Z');
		b = reportBracketMatch(b, w1[1].id, w1[1].topPlayerId!); stamp(w1[1].id, '2026-12-08T02:14:00Z');
		const first = bracketRoundFinish(base({ main: b }), 'main', w1[1].id)!;
		expect(first.label).toBe('Main WR1');
		expect(first.sets).toBe(2);
		// No set feeds winners round 1, so it runs from the start of brackets (7:00 PM) to 7:14.
		expect(formatRoundFinish(first, at('2026-12-08T01:00:00Z'))).toBe('⏱️ **Main WR1** done at 7:14 PM · took 14 min · 2 sets · 1 h 14 min since the start');
		const wf = b.matches.find((m) => m.round === 2)!;
		b = reportBracketMatch(b, wf.id, wf.topPlayerId!); stamp(wf.id, '2026-12-08T02:30:00Z');
		const final = bracketRoundFinish(base({ main: b }), 'main', wf.id)!;
		expect(final.label).toBe('Main Winners Final');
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
