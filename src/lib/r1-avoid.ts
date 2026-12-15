/**
 * Keep Swiss round 1 from repeating recent matchups by nudging seeds.
 *
 * Round 1 pairs seed i with seed i + half, so two players with steady ratings land on
 * the same pair week after week (Bochito and alexasf met in round 1 at #154, #156, #158
 * and #160). Looking back only one event misses that whenever one of them skipped the
 * week before, so the seeder now looks back several events, with the newest weighing most.
 *
 * Swaps stay inside a half (who plays top and who plays bottom is still decided by the
 * rating) and move nobody more than `maxMove` places from where the rating put them;
 * the top four seeds move at most one place, since their seed is the one people read.
 */

export function pairKey(a: number, b: number): string {
	return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** How bad each recent pair would be to repeat. Missing pairs cost nothing. */
export type RematchCost = Map<string, number>;

function r1Pairs(n: number): [number, number][] {
	const half = Math.ceil(n / 2);
	const count = n % 2 === 1 ? half - 1 : half;
	return Array.from({ length: count }, (_, i) => [i, i + half] as [number, number]);
}

export function r1Cost<T extends { playerId: number }>(order: T[], cost: RematchCost): number {
	let total = 0;
	for (const [a, b] of r1Pairs(order.length)) total += cost.get(pairKey(order[a].playerId, order[b].playerId)) ?? 0;
	return total;
}

/** Round 1 pairs in `order` that repeat a recent matchup. */
export function r1Repeats<T extends { playerId: number }>(order: T[], cost: RematchCost): [T, T][] {
	return r1Pairs(order.length)
		.filter(([a, b]) => cost.has(pairKey(order[a].playerId, order[b].playerId)))
		.map(([a, b]) => [order[a], order[b]]);
}

/** Returns a new order; the input is left as it was. */
export function avoidR1Rematches<T extends { playerId: number }>(players: T[], cost: RematchCost, maxMove = 3): T[] {
	const order = [...players];
	const n = order.length;
	if (n < 4 || cost.size === 0) return order;
	const half = Math.ceil(n / 2);
	const start = new Map(order.map((p, i) => [p, i]));
	// The bye (odd field) sits at the last top-half seat and plays nobody: leave it there.
	const fixedSeat = n % 2 === 1 ? half - 1 : -1;
	const sameHalf = (i: number, j: number) => (i < half) === (j < half);
	const limit = (seat: number) => (seat < 4 ? 1 : maxMove);

	let current = r1Cost(order, cost);
	for (let step = 0; step < n && current > 0; step++) {
		let best: { i: number; j: number; cost: number } | undefined;
		for (let i = 0; i < n; i++) {
			for (let j = i + 1; j <= Math.min(n - 1, i + maxMove); j++) {
				if (!sameHalf(i, j) || i === fixedSeat || j === fixedSeat) continue;
				const from = start.get(order[i])!, to = start.get(order[j])!;
				if (Math.abs(j - from) > Math.min(limit(from), limit(j)) || Math.abs(i - to) > Math.min(limit(to), limit(i))) continue;
				[order[i], order[j]] = [order[j], order[i]];
				const c = r1Cost(order, cost);
				[order[i], order[j]] = [order[j], order[i]];
				// Prefer the biggest saving, then the shortest move.
				if (c < current && (!best || c < best.cost || (c === best.cost && j - i < best.j - best.i))) best = { i, j, cost: c };
			}
		}
		if (!best) break;
		[order[best.i], order[best.j]] = [order[best.j], order[best.i]];
		current = best.cost;
	}
	return order;
}
