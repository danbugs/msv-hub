import { describe, it, expect } from 'vitest';
import { generateBracket, assignBracketStations, recommendStreamMatches, streamAppearances, reportBracketMatch, hasFinalWaitingForStream } from './swiss';
import type { PlayerStanding, BracketState } from '$lib/types/tournament';

const settings = { numRounds: 3, numStations: 8, streamStation: 1 };
const ids = Array.from({ length: 8 }, (_, i) => `p${i + 1}`);
const stand = (id: string, seed: number, wins: number, losses: number): PlayerStanding =>
	({ gamerTag: id, entrantId: id, seed, wins, losses, opponents: [], opponentWins: 0, byes: 0 });

describe('stream spread', () => {
	it('counts every stream appearance tonight, Swiss and brackets', () => {
		const main = generateBracket('main', ids.map((entrantId, i) => ({ entrantId, seed: i + 1 })), []);
		main.matches[0] = { ...main.matches[0], isStream: true };
		const count = streamAppearances({
			rounds: [{ matches: [{ isStream: true, topPlayerId: 'p1', bottomPlayerId: 'p2' }, { topPlayerId: 'p3', bottomPlayerId: 'p4' }] }],
			brackets: { main }
		});
		expect(count.get('p1')).toBe(1 + Number([main.matches[0].topPlayerId, main.matches[0].bottomPlayerId].includes('p1')));
		expect(count.get('p3') ?? 0).toBe(Number([main.matches[0].topPlayerId, main.matches[0].bottomPlayerId].includes('p3')));
	});

	it('a Swiss set with someone already streamed tonight only gets stream when every set has one', () => {
		// p1 v p2 is the hype set (both 0-2, elimination on the line), but p1 was streamed in round 1.
		const standings = new Map(ids.map((id, i) => [id, stand(id, i + 1, i < 2 ? 0 : 1, i < 2 ? 2 : 1)]));
		const pairs: [string, string][] = [['p1', 'p2'], ['p3', 'p4'], ['p5', 'p6'], ['p7', 'p8']];
		for (let i = 0; i < 20; i++) {
			const recs = recommendStreamMatches(pairs, standings, ids.map((id) => ({ id, gamerTag: id })) as never, undefined, new Map([['p1', 1]]));
			expect(recs[0].matchId).not.toBe('r3-p1-p2');
		}
		const all = new Map(ids.map((id) => [id, 1]));
		const recs = recommendStreamMatches(pairs, standings, ids.map((id) => ({ id, gamerTag: id })) as never, undefined, all);
		// Once everyone has had stream, hype decides again.
		expect(recs.map((r) => r.hypeScore)).toEqual([...recs.map((r) => r.hypeScore)].sort((a, b) => b - a));
	});

	it('the bracket streams the set whose players have had it least, deepest first among those', () => {
		let main: BracketState = generateBracket('main', ids.map((entrantId, i) => ({ entrantId, seed: i + 1 })), []);
		// Play winners round 1 with no stations, so all of round 2 is waiting at once.
		for (const m of main.matches.filter((x) => x.round === 1 && x.topPlayerId && x.bottomPlayerId)) {
			main = reportBracketMatch(main, m.id, m.topPlayerId!);
		}
		const ready = main.matches.filter((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId);
		// Everyone in winners round 2 has been on stream; losers round 1 hasn't.
		const streamed = new Set(ready.filter((m) => m.round > 0).flatMap((m) => [m.topPlayerId!, m.bottomPlayerId!]));
		const counts = new Map([...streamed].map((id) => [id, 2]));
		for (let i = 0; i < 20; i++) {
			const out = assignBracketStations(main, settings, 'main', false, counts);
			const pick = out.matches.find((m) => m.isStream && !m.winnerId)!;
			expect(streamed.has(pick.topPlayerId!) || streamed.has(pick.bottomPlayerId!)).toBe(false);
			// Among the fresh sets, winners round 2 beats losers round 1.
			expect(pick.round).toBe(Math.max(...ready.filter((m) => !streamed.has(m.topPlayerId!) && !streamed.has(m.bottomPlayerId!)).map((m) => m.round)));
		}
	});

	it('grand finals go on stream however often its players have been on it', () => {
		const two = generateBracket('main', [{ entrantId: 'p1', seed: 1 }, { entrantId: 'p2', seed: 2 }, { entrantId: 'p3', seed: 3 }, { entrantId: 'p4', seed: 4 }], []);
		let b = two;
		const play = () => {
			const m = b.matches.find((x) => x.topPlayerId && x.bottomPlayerId && !x.winnerId && !x.id.includes('-GF'))!;
			b = reportBracketMatch(b, m.id, m.topPlayerId!);
		};
		while (!b.matches.some((x) => x.id.includes('-GF-') && x.topPlayerId && x.bottomPlayerId)) play();
		const gf = b.matches.find((x) => x.id.includes('-GF-'))!;
		const out = assignBracketStations(b, settings, 'main', false, new Map([[gf.topPlayerId!, 5], [gf.bottomPlayerId!, 5]]));
		expect(out.matches.find((x) => x.id === gf.id)!.isStream).toBe(true);
	});
	it('winners and losers finals go on stream however often their players have been on it', () => {
		let b: BracketState = generateBracket('main', ids.map((entrantId, i) => ({ entrantId, seed: i + 1 })), []);
		const wf = Math.max(...b.matches.filter((m) => !m.id.includes('-GF')).map((m) => m.round));
		// Play until winners finals is ready, leaving one earlier losers set open beside it.
		for (let guard = 0; guard < 50; guard++) {
			const open = b.matches.filter((x) => x.topPlayerId && x.bottomPlayerId && !x.winnerId);
			if (open.some((m) => m.round === wf)) break;
			b = reportBracketMatch(b, open[0].id, open[0].topPlayerId!);
		}
		const final = b.matches.find((m) => m.round === wf && m.topPlayerId && m.bottomPlayerId && !m.winnerId)!;
		const counts = new Map([[final.topPlayerId!, 3], [final.bottomPlayerId!, 3]]);
		const out = assignBracketStations(b, settings, 'main', false, counts);
		expect(out.matches.find((m) => m.id === final.id)!.isStream).toBe(true);
	});
	it('a final waits for a busy stream setup and takes it once it frees', () => {
		let b: BracketState = generateBracket('main', ids.map((entrantId, i) => ({ entrantId, seed: i + 1 })), []);
		const wf = Math.max(...b.matches.filter((m) => !m.id.includes('-GF')).map((m) => m.round));
		// Get to the last set before winners finals, with a losers set on stream meanwhile.
		for (let guard = 0; guard < 50; guard++) {
			const open = b.matches.filter((x) => x.topPlayerId && x.bottomPlayerId && !x.winnerId);
			const feeders = b.matches.filter((m) => m.round === wf - 1);
			if (feeders.filter((m) => !m.winnerId).length === 1 && open.some((m) => m.round < 0)) break;
			const next = open.find((m) => m.round !== wf - 1 || feeders.filter((f) => !f.winnerId).length > 1) ?? open[0];
			b = reportBracketMatch(b, next.id, next.topPlayerId!);
		}
		const losersSet = b.matches.find((m) => m.round < 0 && m.topPlayerId && m.bottomPlayerId && !m.winnerId)!;
		b = { ...b, matches: b.matches.map((m) => (m.id === losersSet.id ? { ...m, station: 1, isStream: true } : m)) };
		const lastFeeder = b.matches.find((m) => m.round === wf - 1 && !m.winnerId)!;
		b = reportBracketMatch(b, lastFeeder.id, lastFeeder.topPlayerId!, undefined, undefined, 2, 0, settings, 'main');
		const final = () => b.matches.find((m) => m.round === wf)!;
		expect(final().topPlayerId && final().bottomPlayerId).toBeTruthy();
		expect(final().station).toBeUndefined(); // waiting for the stream
		expect(hasFinalWaitingForStream(b)).toBe(true);
		b = reportBracketMatch(b, losersSet.id, losersSet.topPlayerId!, undefined, undefined, 2, 0, settings, 'main');
		expect(final().isStream).toBe(true);
		expect(final().station).toBe(1);
		expect(hasFinalWaitingForStream(b)).toBe(false);
	});
});
