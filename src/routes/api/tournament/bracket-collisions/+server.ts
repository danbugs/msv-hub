import type { RequestHandler } from './$types';
import { predictBracketMatchups, predictSwissR1Matchups, fetchRecentMatchups, resolveCollisions } from '$lib/server/bracket-predict';

export const config = { maxDuration: 300 };

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const body = await request.json();
	const { entrants, fix, mode } = body as {
		entrants: { seedNum: number; gamerTag: string; playerId?: number }[];
		fix?: boolean;
		mode?: string;
	};
	// Macro opens with the bracket; every other mode opens with a Swiss round, so that is
	// the round whose rematches can still be moved apart by seeding.
	const predict = mode === 'gauntlet' ? predictBracketMatchups : predictSwissR1Matchups;

	if (!entrants?.length) {
		return Response.json({ error: 'entrants required' }, { status: 400 });
	}

	const recentMatches = await fetchRecentMatchups(entrants);

	function pairKey(a: number, b: number): string {
		return a < b ? `${a}:${b}` : `${b}:${a}`;
	}

	function findCollisions(ents: { seedNum: number; gamerTag: string; playerId?: number }[]) {
		return predict(ents)
			.filter((m) => m.playerId1 && m.playerId2 && recentMatches.has(pairKey(m.playerId1, m.playerId2)))
			.map((m) => {
				const history = recentMatches.get(pairKey(m.playerId1!, m.playerId2!))!;
				return {
					seed1: m.seed1, seed2: m.seed2,
					tag1: m.tag1, tag2: m.tag2,
					round: m.round, bracket: m.bracket,
					event: history.event,
					count: history.count,
					isRegional: history.isRegional
				};
			});
	}

	if (fix) {
		const { fixed, swaps } = resolveCollisions(entrants, recentMatches, predict);
		const collisions = findCollisions(fixed);
		return Response.json({ collisions, fixedEntrants: fixed, swaps });
	}

	return Response.json({ collisions: findCollisions(entrants) });
};
