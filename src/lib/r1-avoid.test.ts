import { describe, it, expect } from 'vitest';
import { avoidR1Rematches, r1Repeats, r1Cost, pairKey, type RematchCost } from './r1-avoid';

const field = (n: number) => Array.from({ length: n }, (_, i) => ({ playerId: i + 1 }));
const cost = (pairs: [number, number, number?][]): RematchCost => new Map(pairs.map(([a, b, w]) => [pairKey(a, b), w ?? 1]));

describe('avoidR1Rematches', () => {
	it('splits a pair that keeps meeting in round 1 (seeds 12 and 28 of 32)', () => {
		const players = field(32);
		const out = avoidR1Rematches(players, cost([[12, 28]]));
		expect(r1Repeats(out, cost([[12, 28]]))).toEqual([]);
		// Everyone stays in their half and within three places.
		out.forEach((p, i) => {
			expect(p.playerId <= 16).toBe(i < 16);
			expect(Math.abs(p.playerId - 1 - i)).toBeLessThanOrEqual(3);
		});
	});

	it('leaves the input untouched and changes nothing when there is nothing to avoid', () => {
		const players = field(8);
		const copy = [...players];
		expect(avoidR1Rematches(players, new Map())).toEqual(copy);
		avoidR1Rematches(players, cost([[1, 5]]));
		expect(players).toEqual(copy);
	});

	it('moves the top four seeds at most one place', () => {
		// Seed 1 v 17 repeats; moving 17 is allowed, moving 1 to 4 is not.
		const out = avoidR1Rematches(field(32), cost([[1, 17], [1, 18], [1, 19], [1, 20], [2, 17]]));
		for (let i = 0; i < 4; i++) expect(Math.abs(out[i].playerId - 1 - i)).toBeLessThanOrEqual(1);
	});

	it('keeps the bye on the middle seed in an odd field', () => {
		const out = avoidR1Rematches(field(9), cost([[1, 6], [2, 7], [3, 8], [4, 9]]));
		expect(out[4].playerId).toBe(5);
	});

	it('gives up the older rematch first when both cannot be avoided', () => {
		// 4 players: pairs are (1,3) and (2,4); swapping 3 and 4 gives (1,4) and (2,3).
		const out = avoidR1Rematches(field(4), cost([[1, 3, 4], [1, 4, 1], [2, 3, 1]]));
		expect(r1Cost(out, cost([[1, 3, 4], [1, 4, 1], [2, 3, 1]]))).toBe(2);
		expect(r1Repeats(out, cost([[1, 3]]))).toEqual([]);
	});
});
