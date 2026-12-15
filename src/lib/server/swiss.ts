/**
 * Swiss pairing engine — ported from daness_v2.py
 *
 * Handles: pairing with rematch avoidance, standings, Cinderella bonuses,
 * final standings, bracket generation, station assignment, stream recommendations.
 */

import type {
	Entrant,
	SwissMatch,
	SwissRound,
	PlayerStanding,
	FinalStanding,
	StreamRecommendation,
	TournamentSettings,
	TournamentMode
} from '$lib/types/tournament';
import { microRoundOrder, macroRoundOrder, dependencyRoundOrder } from '$lib/waves';
import { isAllToMainMode } from '$lib/modes';

// ── Standings ────────────────────────────────────────────────────────────

export function calculateStandings(
	entrants: Entrant[],
	rounds: SwissRound[]
): Map<string, PlayerStanding> {
	const standings = new Map<string, PlayerStanding>();

	for (const e of entrants) {
		standings.set(e.id, {
			gamerTag: e.gamerTag,
			entrantId: e.id,
			seed: e.initialSeed,
			wins: 0,
			losses: 0,
			opponents: [],
			opponentWins: 0,
			byes: 0
		});
	}

	for (const round of rounds) {
		if (round.byePlayerId) {
			const s = standings.get(round.byePlayerId);
			if (s) {
				s.wins++;
				s.byes++;
				s.opponents.push('BYE');
			}
		}

		for (const match of round.matches) {
			if (!match.winnerId) continue;
			const top = standings.get(match.topPlayerId);
			const bot = standings.get(match.bottomPlayerId);
			if (!top || !bot) continue;

			top.opponents.push(match.bottomPlayerId);
			bot.opponents.push(match.topPlayerId);

			if (match.winnerId === match.topPlayerId) {
				top.wins++;
				bot.losses++;
			} else {
				bot.wins++;
				top.losses++;
			}
		}
	}

	// Calculate opponent wins
	for (const [, info] of standings) {
		for (const oppId of info.opponents) {
			const opp = standings.get(oppId);
			if (opp) info.opponentWins += opp.wins;
		}
	}

	return standings;
}

// ── Recommended rounds ───────────────────────────────────────────────────

export function calculateRecommendedRounds(numPlayers: number, numSetups?: number): number | null {
	if (numPlayers <= 0) return 3;

	const idealRounds = Math.min(5, Math.max(3, Math.ceil(Math.log2(numPlayers))));

	if (numSetups === undefined) return idealRounds;

	const matchesPerRound = Math.floor(numPlayers / 2);

	if (numSetups >= matchesPerRound) return idealRounds;
	if (numSetups < Math.floor(matchesPerRound / 2)) return null; // unrunnable

	// Only reduce rounds when shortage is significant (>20% of matches)
	const shortage = matchesPerRound - numSetups;
	if (shortage <= Math.floor(matchesPerRound * 0.2)) return idealRounds;
	if (shortage <= Math.floor(matchesPerRound * 0.5)) return Math.max(3, idealRounds - 1);
	return Math.max(3, idealRounds - 2);
}

// ── Seeded PRNG (mulberry32) ─────────────────────────────────────────────

function mulberry32(seed: number) {
	let s = seed | 0;
	return () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

// ── Swiss pairing ────────────────────────────────────────────────────────

type PlayerEntry = [string, PlayerStanding]; // [entrantId, standing]

export function calculateSwissPairings(
	standings: Map<string, PlayerStanding>,
	roundNumber: number
): { pairings: [PlayerEntry, PlayerEntry][]; bye: PlayerEntry | null } {
	const totalPlayers = standings.size;
	const isPowerOf2 = (totalPlayers & (totalPlayers - 1)) === 0 && totalPlayers > 0;

	// Date-based variance seed
	const today = new Date();
	const weekSeed = today.getFullYear() * 10000 + (today.getMonth() + 1) * 100 + today.getDate();
	const rng = mulberry32(weekSeed);

	function canPair(p1: PlayerEntry, p2: PlayerEntry): boolean {
		return !p1[1].opponents.includes(p2[0]) && !p2[1].opponents.includes(p1[0]);
	}

	function getPairingQuality(p1: PlayerEntry, p2: PlayerEntry): number {
		const seedDiff = Math.abs(p1[1].seed - p2[1].seed);
		// Heavy penalty for matching players with different win-loss differentials
		const wl1 = p1[1].wins - p1[1].losses;
		const wl2 = p2[1].wins - p2[1].losses;
		const recordDiff = Math.abs(wl1 - wl2);
		let recordPenalty = recordDiff * 200;

		// CROSS-GROUP FAIRNESS: don't waste a "qualifying match" player (at 0 W/L
		// differential, e.g. 2-2) on an already-qualified player (differential ≥ 2,
		// e.g. 3-1 or 4-0). Prefer pairing qualified vs qualified or qualified vs
		// already-eliminated-ish (wl ≤ -2). Adds a big extra penalty to the bad case.
		if ((wl1 >= 2 && wl2 === 0) || (wl2 >= 2 && wl1 === 0)) {
			recordPenalty += 1500;
		}

		// Within a record group, prefer MAXIMUM seed spread (top seeds play bottom seeds).
		// Lower score = better. Invert seedDiff so larger spread scores lower.
		const maxSpread = totalPlayers;
		const spreadScore = maxSpread - seedDiff;
		return spreadScore + recordPenalty;
	}

	// Group players by record
	const groups = new Map<string, PlayerEntry[]>();
	for (const [id, info] of standings) {
		const key = `${info.wins}-${info.losses}`;
		const group = groups.get(key) ?? [];
		group.push([id, info]);
		groups.set(key, group);
	}

	// Sort groups: wins desc, losses asc
	const sortedGroups = [...groups.entries()].sort((a, b) => {
		const [aw, al] = a[0].split('-').map(Number);
		const [bw, bl] = b[0].split('-').map(Number);
		if (aw !== bw) return bw - aw;
		return al - bl;
	});

	// ── Backtracking matcher ──────────────────────────────────────────

	function findPerfectMatchingBacktrack(
		players: PlayerEntry[],
		currentMatching: [PlayerEntry, PlayerEntry][] = [],
		usedPlayers: Set<string> = new Set()
	): [PlayerEntry, PlayerEntry][] | null {
		if (usedPlayers.size === players.length) return currentMatching;

		let p1: PlayerEntry | null = null;
		for (const p of players) {
			if (!usedPlayers.has(p[0])) { p1 = p; break; }
		}
		if (!p1) return currentMatching;

		const validOpponents: [PlayerEntry, number][] = [];
		for (const p2 of players) {
			if (!usedPlayers.has(p2[0]) && p1[0] !== p2[0] && canPair(p1, p2)) {
				validOpponents.push([p2, getPairingQuality(p1, p2)]);
			}
		}
		validOpponents.sort((a, b) => a[1] - b[1]);

		for (const [p2] of validOpponents) {
			const newMatching: [PlayerEntry, PlayerEntry][] = [...currentMatching, [p1!, p2]];
			const newUsed = new Set(usedPlayers);
			newUsed.add(p1![0]);
			newUsed.add(p2[0]);

			const result = findPerfectMatchingBacktrack(players, newMatching, newUsed);
			if (result && result.length * 2 === players.length) return result;
		}

		return null;
	}

	function findPerfectMatchingLargeGroup(
		players: PlayerEntry[]
	): [PlayerEntry, PlayerEntry][] | null {
		const n = players.length;
		if (n % 2 !== 0) return null;
		const half = n / 2;

		// Strategy 1: Swiss-style top-half vs bottom-half (fold pattern)
		const sorted = [...players].sort((a, b) => a[1].seed - b[1].seed);
		const swissPairs: [PlayerEntry, PlayerEntry][] = [];
		const usedIndices = new Set<number>();

		for (let i = 0; i < half; i++) {
			if (usedIndices.has(i)) continue;
			for (let offset = 0; offset < 3; offset++) {
				const j = i + half + (offset > 0 ? offset - 1 : 0);
				if (j >= 0 && j < n && !usedIndices.has(j) && canPair(sorted[i], sorted[j])) {
					swissPairs.push([sorted[i], sorted[j]]);
					usedIndices.add(i);
					usedIndices.add(j);
					break;
				}
			}
		}
		if (swissPairs.length === half) return swissPairs;

		// Strategy 2: Greedy weighted matching
		const validPairings: [number, number, number][] = [];
		for (let i = 0; i < n; i++) {
			for (let j = i + 1; j < n; j++) {
				if (canPair(players[i], players[j])) {
					validPairings.push([i, j, getPairingQuality(players[i], players[j])]);
				}
			}
		}
		validPairings.sort((a, b) => a[2] - b[2]);

		const matched = new Set<number>();
		const resultPairs: [PlayerEntry, PlayerEntry][] = [];

		for (const [i, j] of validPairings) {
			if (!matched.has(i) && !matched.has(j)) {
				resultPairs.push([players[i], players[j]]);
				matched.add(i);
				matched.add(j);
				if (resultPairs.length === half) return resultPairs;
			}
		}

		// Strategy 3: Backtrack remaining
		if (resultPairs.length > half - 2) {
			const remaining = players.filter((_, i) => !matched.has(i));
			if (remaining.length <= 4) {
				const extra = findPerfectMatchingBacktrack(remaining);
				if (extra) return [...resultPairs, ...extra];
			}
		}

		return null;
	}

	function findValidPairingForGroup(players: PlayerEntry[]): [PlayerEntry, PlayerEntry][] | null {
		if (players.length === 0) return [];
		if (players.length === 1) return null;

		// Sort deterministically by seed — fold pattern pairs top vs bottom
		const sorted = [...players].sort((a, b) => a[1].seed - b[1].seed);

		if (sorted.length <= 8) return findPerfectMatchingBacktrack(sorted);
		return findPerfectMatchingLargeGroup(sorted);
	}

	// ── Main pairing logic ────────────────────────────────────────────

	const pairings: [PlayerEntry, PlayerEntry][] = [];
	const used = new Set<string>();

	// Round 1: all players are 0-0 — use deterministic seed-order pairing (1 vs N/2+1,
	// 2 vs N/2+2, …) to match StartGG's seeded-event pairings exactly.
	// When odd, StartGG pads to the next even number — the player who would face
	// the phantom slot gets the BYE (e.g., 31 players → seed 16 gets BYE).
	if (roundNumber === 1) {
		const allPlayers = [...standings.entries()].sort((a, b) => a[1].seed - b[1].seed);
		let byeEntry: PlayerEntry | null = null;

		if (allPlayers.length % 2 === 1) {
			const padded = allPlayers.length + 1;
			const half = padded / 2;
			byeEntry = allPlayers[half - 1];
			const topHalf = allPlayers.slice(0, half - 1);
			const bottomHalf = allPlayers.slice(half);
			for (let i = 0; i < topHalf.length; i++) {
				pairings.push([topHalf[i], bottomHalf[i]]);
			}
		} else {
			const half = allPlayers.length / 2;
			for (let i = 0; i < half; i++) {
				pairings.push([allPlayers[i], allPlayers[i + half]]);
			}
		}
		return { pairings, bye: byeEntry };
	}

	for (const [, players] of sortedGroups) {
		const available = players.filter((p) => !used.has(p[0]));
		if (available.length < 2) {
			// All go to unpaired
			continue;
		}

		let heldOut: PlayerEntry | null = null;
		if (available.length % 2 === 1) {
			// Hold out player with most flexibility for cross-group pairing
			let bestPlayer: PlayerEntry | null = null;
			let bestFlex = -1;
			for (const player of available) {
				let flex = 0;
				for (const other of available) {
					if (other[0] !== player[0] && canPair(player, other)) flex++;
				}
				if (flex > bestFlex) { bestFlex = flex; bestPlayer = player; }
			}
			if (bestPlayer) {
				heldOut = bestPlayer;
				available.splice(available.indexOf(heldOut), 1);
			}
		}

		const groupPairings = findValidPairingForGroup(available);
		if (groupPairings) {
			for (const [p1, p2] of groupPairings) {
				used.add(p1[0]);
				used.add(p2[0]);
			}
			pairings.push(...groupPairings);
		} else {
			// Fallback: greedy
			const temp = [...available];
			while (temp.length >= 2) {
				const p1 = temp[0];
				let bestOpp: PlayerEntry | null = null;
				let bestQuality = Infinity;
				for (const p2 of temp.slice(1)) {
					if (canPair(p1, p2)) {
						const q = getPairingQuality(p1, p2);
						if (q < bestQuality) { bestQuality = q; bestOpp = p2; }
					}
				}
				if (bestOpp) {
					pairings.push([p1, bestOpp]);
					used.add(p1[0]);
					used.add(bestOpp[0]);
					temp.splice(temp.indexOf(p1), 1);
					temp.splice(temp.indexOf(bestOpp), 1);
				} else {
					break;
				}
			}
		}
	}

	// Handle unpaired players (cross-group pairing)
	const unpaired = [...standings.entries()]
		.filter(([id]) => !used.has(id))
		.map(([id, info]) => [id, info] as PlayerEntry)
		.sort((a, b) => -(a[1].wins - a[1].losses) - (-(b[1].wins - b[1].losses)) || a[1].seed - b[1].seed + (rng() - 0.5) * 2);

	let bye: PlayerEntry | null = null;

	if (unpaired.length % 2 === 1) {
		// Assign bye to player with fewest byes (then best record, then best seed)
		const sorted = [...unpaired].sort(
			(a, b) => a[1].byes - b[1].byes || -(a[1].wins - a[1].losses) - (-(b[1].wins - b[1].losses)) || a[1].seed - b[1].seed
		);
		bye = sorted[0];
		unpaired.splice(unpaired.indexOf(bye), 1);
	}

	if (unpaired.length >= 2) {
		const crossPairs = findValidPairingForGroup(unpaired);
		if (crossPairs) {
			for (const [p1, p2] of crossPairs) {
				used.add(p1[0]);
				used.add(p2[0]);
			}
			pairings.push(...crossPairs);
		} else {
			// Last resort: pair sequentially
			for (let i = 0; i < unpaired.length - 1; i += 2) {
				pairings.push([unpaired[i], unpaired[i + 1]]);
				used.add(unpaired[i][0]);
				used.add(unpaired[i + 1][0]);
			}
		}
	}

	return { pairings, bye };
}

// ── Station assignment ───────────────────────────────────────────────────

export function assignStations(
	matches: SwissMatch[],
	settings: TournamentSettings,
	streamRecommendations?: StreamRecommendation[]
): SwissMatch[] {
	const assigned = [...matches];

	// Put best stream match on stream station
	if (streamRecommendations?.length) {
		const streamMatchId = streamRecommendations[0].matchId;
		const idx = assigned.findIndex((m) => m.id === streamMatchId);
		if (idx >= 0) {
			assigned[idx] = { ...assigned[idx], station: settings.streamStation, isStream: true };
		}
	}

	// Assign remaining stations round-robin
	let nextStation = 1;
	for (let i = 0; i < assigned.length; i++) {
		if (assigned[i].station !== undefined) continue;
		// Skip stream station
		while (nextStation === settings.streamStation && assigned.some((m) => m.isStream)) {
			nextStation++;
		}
		if (nextStation > settings.numStations) nextStation = 1;
		assigned[i] = { ...assigned[i], station: nextStation };
		nextStation++;
	}

	return assigned;
}

// ── Bracket station assignment ────────────────────────────────────────────

/** Winners finals, losers finals and grand finals: what people tune in for, always streamed. */
export function isBracketFinal(bracket: BracketState, m: BracketMatch): boolean {
	if (m.id.includes('-GF')) return true;
	const sides = bracket.matches.filter((x) => !x.id.includes('-GF'));
	const winnersFinal = Math.max(...sides.map((x) => x.round));
	const losersFinal = Math.min(...sides.map((x) => x.round));
	return m.round === winnersFinal || (losersFinal < 0 && m.round === losersFinal);
}

/** A main final ready to play but held off a station until the stream setup is free. */
export function hasFinalWaitingForStream(main: BracketState | undefined): boolean {
	return !!main?.matches.some((m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId && m.station === undefined && isBracketFinal(main, m));
}

export function assignBracketStations(
	bracket: BracketState,
	settings: TournamentSettings,
	bracketName?: 'main' | 'redemption',
	otherBracketHasStream?: boolean,
	/** Cumulative stream appearances per player across all rounds + brackets */
	streamCountByPlayer?: Map<string, number>,
	/** Stations occupied by the other bracket (gauntlet mode cross-bracket awareness) */
	externalOccupiedStations?: Set<number>,
	mode?: TournamentMode
): BracketState {
	const updated = { ...bracket, matches: bracket.matches.map((m) => ({ ...m })) };

	// Find ready matches that don't have a station yet
	const ready = updated.matches.filter(
		(m) => m.topPlayerId && m.bottomPlayerId && !m.winnerId && m.station === undefined
	);
	if (ready.length === 0) return updated;

	// Build wave-order priority: earlier waves get stations first
	const usesMacroOrder = bracketName === 'main' && isAllToMainMode(mode);
	const groups = bracket.winnersCount ? dependencyRoundOrder(updated.matches)
		: usesMacroOrder ? macroRoundOrder(updated.matches) : microRoundOrder(updated.matches);
	const waveOrder = new Map<string, number>();
	for (let g = 0; g < groups.length; g++) {
		for (const m of groups[g]) waveOrder.set(m.id, g);
	}
	ready.sort((a, b) => (waveOrder.get(a.id) ?? Infinity) - (waveOrder.get(b.id) ?? Infinity));

	const isFinal = (m: BracketMatch) => isBracketFinal(updated, m);

	// Only auto-assign stream for main bracket, and only if no other bracket has stream
	const activeStream = updated.matches.find((m) => m.isStream && !m.winnerId);
	if (bracketName !== 'redemption' && !activeStream && !otherBracketHasStream) {
		// The finals always go on stream. Otherwise the stream goes to the set whose
		// players have been on it least tonight, so the same top seeds aren't streamed
		// every round; among those, the deepest set (GFR > GF > winners > losers).
		function priority(m: BracketMatch): number {
			if (m.id.includes('-GFR-')) return 100000;
			if (m.id.includes('-GF-')) return 90000;
			if (m.round > 0) return 10000 + m.round; // winners: higher round = higher priority
			return Math.abs(m.round); // losers: deeper round = higher priority
		}
		const streamCount = (id?: string) => (id ? streamCountByPlayer?.get(id) ?? 0 : 0);
		const seen = (m: BracketMatch) => (isFinal(m) ? 0 : streamCount(m.topPlayerId) + streamCount(m.bottomPlayerId));
		const topPMatches = [...ready];
		// Shuffle first so equal sets get a fair random pick
		for (let i = topPMatches.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[topPMatches[i], topPMatches[j]] = [topPMatches[j], topPMatches[i]];
		}
		topPMatches.sort((a, b) => seen(a) - seen(b) || priority(b) - priority(a));
		const streamCandidate = topPMatches[0];
		if (streamCandidate) {
			const idx = updated.matches.findIndex((m) => m.id === streamCandidate.id);
			// NOTE: do NOT clear isStream from previously-streamed matches.
			// Keep the flag as history so the UI can show the path stream took through
			// the bracket. activeStream check already gates on !winnerId, so retaining
			// the flag on reported matches doesn't block reassignment.
			updated.matches[idx] = { ...updated.matches[idx], station: settings.streamStation, isStream: true };
		}
	}

	// Build station pool for this bracket (excluding stream station)
	const allRegular = Array.from({ length: settings.numStations }, (_, i) => i + 1)
		.filter((s) => s !== settings.streamStation);
	const halfIdx = Math.floor(allRegular.length / 2);
	const otherBracketActive = externalOccupiedStations && externalOccupiedStations.size > 0;
	// A split-start main bracket keeps the whole room while redemption fills up beside it:
	// its second wave needs more than half the stations. It just steps around the ones
	// redemption is using.
	const stationPool = bracketName === 'redemption'
		? allRegular.slice(halfIdx)
		: otherBracketActive && !bracket.winnersCount ? allRegular.slice(0, halfIdx) : allRegular;

	// Collect stations already in use by active (unreported) matches + other bracket
	const usedStations = new Set(
		updated.matches
			.filter((m) => m.station !== undefined && !m.winnerId)
			.map((m) => m.station!)
	);
	if (externalOccupiedStations) {
		for (const s of externalOccupiedStations) usedStations.add(s);
	}

	for (const rm of ready) {
		const i = updated.matches.findIndex((m) => m.id === rm.id);
		if (i < 0) continue;
		if (updated.matches[i].station !== undefined) continue;
		// A final waits for the stream setup rather than starting off stream; the report
		// that frees the stream puts it there.
		if (bracketName !== 'redemption' && isFinal(rm) && (activeStream || otherBracketHasStream)) continue;
		for (const s of stationPool) {
			if (usedStations.has(s)) continue;
			updated.matches[i] = { ...updated.matches[i], station: s };
			usedStations.add(s);
			break;
		}
	}

	return updated;
}

// ── Stream recommendations ───────────────────────────────────────────────

export function recommendStreamMatches(
	pairings: [string, string][],
	standings: Map<string, PlayerStanding>,
	entrants: Entrant[],
	recentStreamPlayerIds?: Set<string>,
	/** Cumulative stream appearances per player across all rounds + brackets */
	streamCountByPlayer?: Map<string, number>
): StreamRecommendation[] {
	const entrantMap = new Map(entrants.map((e) => [e.id, e]));

	const currentRound =
		pairings.length > 0
			? (() => {
				const s = standings.get(pairings[0][0]);
				return s ? s.wins + s.losses + 1 : 1;
			})()
			: 1;

	const totalPlayers = standings.size;

	const scored: StreamRecommendation[] = pairings.map(([topId, botId]) => {
		const top = standings.get(topId)!;
		const bot = standings.get(botId)!;
		let hypeScore = 0;
		const reasons: string[] = [];

		// Factor 1: Critical R5 matches
		if (currentRound === 5) {
			if (top.wins === 2 && top.losses === 2 && bot.wins === 2 && bot.losses === 2) {
				hypeScore += 50;
				reasons.push('Bracket qualification on the line');
			} else if ((top.wins === 3 && bot.wins === 3) || (top.wins === 1 && bot.wins === 1)) {
				hypeScore += 30;
				reasons.push('Final round seeding implications');
			}
		}

		// Factor 2: Elimination pressure
		if (currentRound >= 3) {
			if (top.losses === 2 && bot.losses === 2) {
				hypeScore += 35;
				reasons.push('Elimination zone battle');
			} else if (top.wins === 2 && top.losses === 0 && bot.wins === 2 && bot.losses === 0) {
				hypeScore += 30;
				reasons.push('Clash of the undefeated');
			}
		}

		// Factor 3: David vs Goliath
		const seedDiff = Math.abs(top.seed - bot.seed);
		if (seedDiff >= 12) {
			hypeScore += 15;
			reasons.push('David vs Goliath');
		}

		// Factor 4: High momentum
		if (top.wins >= 2 && bot.wins >= 2 && currentRound >= 3) {
			hypeScore += 10;
			reasons.push('High momentum clash');
		}

		// Penalty for top seeds in early rounds
		if (currentRound <= 3 && (top.seed <= 4 || bot.seed <= 4)) {
			hypeScore -= 10;
		}

		// Penalty for players who were on stream last round (prevents back-to-back)
		if (recentStreamPlayerIds?.has(topId) || recentStreamPlayerIds?.has(botId)) {
			hypeScore -= 25;
			reasons.push('⚠ recently on stream');
		}

		// Cumulative penalty: -10 per prior stream appearance, per player.
		// Spreads stream time across more people over a season.
		const topCount = streamCountByPlayer?.get(topId) ?? 0;
		const botCount = streamCountByPlayer?.get(botId) ?? 0;
		const cumulativePenalty = (topCount + botCount) * 10;
		if (cumulativePenalty > 0) {
			hypeScore -= cumulativePenalty;
			if (topCount > 0 || botCount > 0) {
				reasons.push(`on stream ${topCount + botCount}× already`);
			}
		}

		// Small random jitter so stream picks aren't deterministic week-over-week
		hypeScore += Math.random() * 5;

		const matchId = `r${currentRound}-${topId}-${botId}`;
		return {
			matchId,
			topPlayer: entrantMap.get(topId)?.gamerTag ?? topId,
			bottomPlayer: entrantMap.get(botId)?.gamerTag ?? botId,
			hypeScore: Math.max(0, hypeScore),
			reasons
		};
	});

	// Someone already on stream tonight only gets it again when every set has such a player.
	const seen = new Map(pairings.map(([t, b]) => [`r${currentRound}-${t}-${b}`, (streamCountByPlayer?.get(t) ?? 0) + (streamCountByPlayer?.get(b) ?? 0)]));
	return scored.sort((a, b) => (seen.get(a.matchId) ?? 0) - (seen.get(b.matchId) ?? 0) || b.hypeScore - a.hypeScore);
}

/** Times each player has been on stream tonight, Swiss and both brackets. */
export function streamAppearances(t: { rounds?: { matches: { isStream?: boolean; topPlayerId?: string; bottomPlayerId?: string }[] }[]; brackets?: { main?: BracketState; redemption?: BracketState } }): Map<string, number> {
	const count = new Map<string, number>();
	const tally = (m: { isStream?: boolean; topPlayerId?: string; bottomPlayerId?: string }) => {
		if (!m.isStream) return;
		for (const id of [m.topPlayerId, m.bottomPlayerId]) if (id) count.set(id, (count.get(id) ?? 0) + 1);
	};
	for (const r of t.rounds ?? []) r.matches.forEach(tally);
	for (const b of [t.brackets?.main, t.brackets?.redemption]) b?.matches.forEach(tally);
	return count;
}

// ── Cinderella bonus ─────────────────────────────────────────────────────

function getExpectedWins(seed: number, totalPlayers: number, numRounds: number): number {
	if (totalPlayers <= 0 || seed <= 0 || seed > totalPlayers) return numRounds / 2.0;
	const normalizedPosition = (seed - 1) / Math.max(1, totalPlayers - 1);
	const winRate =
		normalizedPosition <= 0.5
			? 0.8 - normalizedPosition * 0.6
			: 0.5 - (normalizedPosition - 0.5) * 0.6;
	return winRate * numRounds;
}

function getCinderellaMultiplier(seed: number, totalPlayers: number): number {
	if (totalPlayers <= 0) return 1.0;
	const pct = seed / totalPlayers;
	if (pct <= 0.25) return 0.0;  // Top quartile: no Cinderella (they're favorites, not underdogs)
	if (pct <= 0.5) return 0.5;
	if (pct <= 0.75) return 1.5;
	return 2.0;
}

function calculateCinderellaBonus(
	seed: number,
	wins: number,
	standing: PlayerStanding,
	allStandings: Map<string, PlayerStanding>,
	rounds: SwissRound[],
	totalPlayers: number,
	numRounds: number
): number {
	const expected = getExpectedWins(seed, totalPlayers, numRounds);
	const above = wins - expected;
	let bonus = 0;

	if (above > 0.5) {
		const mult = getCinderellaMultiplier(seed, totalPlayers);

		for (let i = 0; i < Math.floor(above); i++) {
			bonus += (3 + i * 2) * mult;
		}
		const frac = above - Math.floor(above);
		if (frac > 0) bonus += frac * (3 + Math.floor(above) * 2) * mult;

		// Upset bonus
		const sigThreshold = Math.max(8, Math.floor(totalPlayers / 4));
		const bigThreshold = Math.max(12, Math.floor(totalPlayers / 3));
		const hugeThreshold = Math.max(16, Math.floor(totalPlayers / 2));

		for (const oppId of standing.opponents) {
			const opp = allStandings.get(oppId);
			if (!opp) continue;
			const diff = seed - opp.seed;
			if (diff < sigThreshold) continue;

			// Check if we beat this opponent
			for (const round of rounds) {
				for (const match of round.matches) {
					const isThisMatch =
						(match.topPlayerId === standing.entrantId && match.bottomPlayerId === oppId) ||
						(match.bottomPlayerId === standing.entrantId && match.topPlayerId === oppId);
					if (isThisMatch && match.winnerId === standing.entrantId) {
						if (diff >= hugeThreshold) bonus += 5;
						else if (diff >= bigThreshold) bonus += 3;
						else bonus += 2;
					}
				}
			}
		}
	}

	const maxBonus = Math.min(20.0, totalPlayers * 0.625);
	return Math.min(bonus, maxBonus);
}

// ── Final standings ──────────────────────────────────────────────────────

export function calculateFinalStandings(
	entrants: Entrant[],
	rounds: SwissRound[]
): FinalStanding[] {
	const standings = calculateStandings(entrants, rounds);
	const totalPlayers = entrants.length;
	const numRounds = rounds.length;
	const entrantMap = new Map(entrants.map((e) => [e.id, e]));

	const results: Omit<FinalStanding, 'rank' | 'bracket'>[] = [];

	for (const [, info] of standings) {
		const basePoints = totalPlayers - (info.seed - 1);
		let winPoints = 0;
		let lossPoints = 0;

		for (const oppId of info.opponents) {
			const opp = standings.get(oppId);
			if (!opp) continue;
			const oppBase = totalPlayers - (opp.seed - 1);

			// Check if win or loss against this opponent
			for (const round of rounds) {
				for (const match of round.matches) {
					const isMatch =
						(match.topPlayerId === info.entrantId && match.bottomPlayerId === oppId) ||
						(match.bottomPlayerId === info.entrantId && match.topPlayerId === oppId);
					if (!isMatch || !match.winnerId) continue;

					if (match.winnerId === info.entrantId) {
						winPoints += oppBase * 0.1;
					} else {
						lossPoints -= (totalPlayers - oppBase + 1) * 0.05;
					}
				}
			}
		}

		const cinderellaBonus = calculateCinderellaBonus(
			info.seed, info.wins, info, standings, rounds, totalPlayers, numRounds
		);

		const expected = getExpectedWins(info.seed, totalPlayers, numRounds);
		const totalScore = info.wins * 100 + basePoints + winPoints + lossPoints + cinderellaBonus;

		results.push({
			entrantId: info.entrantId,
			gamerTag: entrantMap.get(info.entrantId)?.gamerTag ?? info.gamerTag,
			wins: info.wins,
			losses: info.losses,
			initialSeed: info.seed,
			totalScore,
			basePoints,
			winPoints,
			lossPoints,
			cinderellaBonus,
			expectedWins: expected,
			winsAboveExpected: info.wins - expected
		});
	}

	// Sort by record group then total score
	const recordGroups = new Map<string, typeof results>();
	for (const r of results) {
		const key = `${r.wins}-${r.losses}`;
		const group = recordGroups.get(key) ?? [];
		group.push(r);
		recordGroups.set(key, group);
	}

	for (const [, group] of recordGroups) {
		// Sort by total score, but use initial seed when scores are within 3 points
		// (small differences come from pairing luck, not actual performance).
		group.sort((a, b) => {
			const scoreDiff = b.totalScore - a.totalScore;
			if (Math.abs(scoreDiff) <= 3) return a.initialSeed - b.initialSeed;
			return scoreDiff;
		});
	}

	const sortedKeys = [...recordGroups.keys()].sort((a, b) => {
		const [aw, al] = a.split('-').map(Number);
		const [bw, bl] = b.split('-').map(Number);
		if (aw !== bw) return bw - aw;
		return al - bl;
	});

	const sorted: FinalStanding[] = [];
	let rank = 1;
	const mainSize = Math.ceil(totalPlayers / 2);

	for (const key of sortedKeys) {
		for (const r of recordGroups.get(key)!) {
			sorted.push({
				...r,
				rank,
				bracket: rank <= mainSize ? 'main' : 'redemption'
			});
			rank++;
		}
	}

	return sorted;
}

// ── Bracket generation (Double Elimination) ──────────────────────────────

import type { BracketMatch, BracketState } from '$lib/types/tournament';

/**
 * Generate standard bracket seeding order for N players (N must be power of 2).
 * Returns an array of 0-indexed seed positions — pairs of (top, bottom) for each match.
 *
 * For 8 players: [0,7, 3,4, 1,6, 2,5] → matches: 1v8, 4v5, 2v7, 3v6
 * For 16 players: [0,15, 7,8, 3,12, 4,11, 1,14, 6,9, 2,13, 5,10]
 *   → matches: 1v16, 8v9, 4v13, 5v12, 2v15, 7v10, 3v14, 6v11
 *
 * This ensures seeds 1 and 2 are in opposite halves and only meet in the final.
 */
export function getStandardBracketOrder(bracketSize: number): number[] {
	// Start with seed 0 (the #1 seed)
	let positions = [0];

	// Recursively split: at each round, for each existing position p,
	// add its mirror (complement) in the current round size
	for (let round = 1; round < bracketSize; round *= 2) {
		const next: number[] = [];
		for (const p of positions) {
			next.push(p);
			next.push(2 * round - 1 - p);
		}
		positions = next;
	}

	return positions;
}

export function generateBracket(
	name: string,
	players: { entrantId: string; seed: number }[],
	allStandings: FinalStanding[],
	settings?: TournamentSettings,
	/** Map of entrantId → set of opponent entrantIds (for rematch avoidance) */
	lastRoundOpponents?: Map<string, string | Set<string>>,
	/**
	 * Split start: the top `winnersCount` seeds start in winners and the rest start in losers.
	 * Ignored unless it leaves at least two players in winners and one in losers.
	 */
	winnersCount?: number
): BracketState {
	const n = players.length;
	const split = winnersCount !== undefined && winnersCount >= 2 && winnersCount < n;
	if (split && lastRoundOpponents && lastRoundOpponents.size > 0) {
		const ordered = orderAvoidingSplitRematches(name, players, allStandings, winnersCount, lastRoundOpponents);
		return generateBracket(name, ordered, allStandings, settings, undefined, winnersCount);
	}
	// Pad to next power of 2 for bracket structure
	const bracketSize = Math.pow(2, Math.ceil(Math.log2(n)));
	const numFirstRoundMatches = bracketSize / 2;

	// Use standard bracket seeding order (same as StartGG):
	const standardOrder = getStandardBracketOrder(bracketSize);
	let sortedPlayers = [...players].sort((a, b) => a.seed - b.seed);

	// Avoid rematches in bracket R1 by swapping bottom-seed players between matches.
	// Not for a split start: there the full bracket's first round is never played, so
	// swapping within it would only shuffle who starts where.
	if (!split && lastRoundOpponents && lastRoundOpponents.size > 0) {
		const order = standardOrder;
		const isOpponent = (playerId: string, opponentId: string): boolean => {
			const entry = lastRoundOpponents.get(playerId);
			if (!entry) return false;
			if (typeof entry === 'string') return entry === opponentId;
			return entry.has(opponentId);
		};

		const swapped = new Set<number>();
		for (let i = 0; i < numFirstRoundMatches; i++) {
			if (swapped.has(i)) continue;
			const topIdx = order[i * 2];
			const botIdx = order[i * 2 + 1];
			if (topIdx >= sortedPlayers.length || botIdx >= sortedPlayers.length) continue;
			const topId = sortedPlayers[topIdx].entrantId;
			const botId = sortedPlayers[botIdx].entrantId;
			if (!isOpponent(topId, botId)) continue;

			// Rematch detected — try swapping bottom player with any other match's bottom player.
			// Prefer partner match (same R2 feeder), then expand to same tier.
			let bestSwap = -1;
			const candidates: number[] = [];
			const partnerIdx = i % 2 === 0 ? i + 1 : i - 1;
			if (partnerIdx >= 0 && partnerIdx < numFirstRoundMatches) candidates.push(partnerIdx);
			const others: number[] = [];
			for (let j = 0; j < numFirstRoundMatches; j++) {
				if (j !== i && j !== partnerIdx && !swapped.has(j)) others.push(j);
			}
			// Nearest seeds first, and never more than three seeds away: with every Swiss
			// opponent to avoid, an uncapped swap could send seed 9 to open against seed 1.
			others.sort((a, b) => Math.abs(order[a * 2 + 1] - botIdx) - Math.abs(order[b * 2 + 1] - botIdx));
			candidates.push(...others);

			for (const j of candidates) {
				if (swapped.has(j)) continue;
				const candBotIdx = order[j * 2 + 1];
				if (candBotIdx >= sortedPlayers.length) continue;
				if (Math.abs(candBotIdx - botIdx) > 3) continue;
				const candBotId = sortedPlayers[candBotIdx].entrantId;
				const candTopIdx = order[j * 2];
				const candTopId = candTopIdx < sortedPlayers.length ? sortedPlayers[candTopIdx].entrantId : undefined;
				// Check swap doesn't create rematches in either match
				if (isOpponent(topId, candBotId)) continue;
				if (candTopId && isOpponent(candTopId, botId)) continue;
				bestSwap = j;
				break;
			}

			if (bestSwap >= 0) {
				const candBotIdx = order[bestSwap * 2 + 1];
				const newPlayers = [...sortedPlayers];
				[newPlayers[botIdx], newPlayers[candBotIdx]] = [newPlayers[candBotIdx], newPlayers[botIdx]];
				sortedPlayers = newPlayers;
				swapped.add(i);
				swapped.add(bestSwap);
			}
		}
	}

	const matches: BracketMatch[] = [];
	let matchCounter = 0;

	// ── Winners bracket ──
	const winnersRounds = Math.ceil(Math.log2(bracketSize));

	// First round: standard seeded matchups
	const firstRoundMatches: BracketMatch[] = [];
	for (let i = 0; i < numFirstRoundMatches; i++) {
		const topSeedPos = standardOrder[i * 2];      // 0-indexed position in seed order
		const botSeedPos = standardOrder[i * 2 + 1];

		const topPlayer = topSeedPos < sortedPlayers.length ? sortedPlayers[topSeedPos].entrantId : undefined;
		const botPlayer = botSeedPos < sortedPlayers.length ? sortedPlayers[botSeedPos].entrantId : undefined;

		const match: BracketMatch = {
			id: `${name}-W${1}-${matchCounter++}`,
			round: 1,
			matchIndex: i,
			topPlayerId: topPlayer,
			bottomPlayerId: botPlayer
		};

		// If only one player (bye), auto-advance
		if (topPlayer && !botPlayer) {
			match.winnerId = topPlayer;
		} else if (!topPlayer && botPlayer) {
			match.winnerId = botPlayer;
		}

		firstRoundMatches.push(match);
	}
	matches.push(...firstRoundMatches);

	// Subsequent winners rounds
	let prevRoundMatches = firstRoundMatches;
	for (let round = 2; round <= winnersRounds; round++) {
		const roundMatches: BracketMatch[] = [];
		for (let i = 0; i < prevRoundMatches.length / 2; i++) {
			const match: BracketMatch = {
				id: `${name}-W${round}-${matchCounter++}`,
				round,
				matchIndex: i
			};
			roundMatches.push(match);

			// Wire up winners from previous round
			const prev1 = prevRoundMatches[i * 2];
			const prev2 = prevRoundMatches[i * 2 + 1];
			prev1.winnerNextMatchId = match.id;
			prev1.winnerNextSlot = 'top';
			prev2.winnerNextMatchId = match.id;
			prev2.winnerNextSlot = 'bottom';
		}
		matches.push(...roundMatches);
		prevRoundMatches = roundMatches;
	}

	// ── Losers bracket ──
	// Structure:
	//   L1        : W1 losers fight each other (2 W1 losers per L1 match)
	//   Even lR   : L(prev) survivors (top) + W(lR/2+1) drop-ins (bottom)
	//   Odd lR ≥3 : L(prev) survivors play each other (count halves)
	const losersRounds = (winnersRounds - 1) * 2;
	let losersPrevMatches: BracketMatch[] = [];

	for (let lRound = 1; lRound <= losersRounds; lRound++) {
		let numMatches: number;
		if (lRound === 1) {
			numMatches = firstRoundMatches.length / 2;
		} else if (lRound % 2 === 0) {
			numMatches = losersPrevMatches.length; // 1:1 with survivors, drop-ins fill other slot
		} else {
			numMatches = Math.floor(losersPrevMatches.length / 2); // pair up survivors
		}

		const roundMatches: BracketMatch[] = [];
		for (let i = 0; i < numMatches; i++) {
			roundMatches.push({
				id: `${name}-L${lRound}-${matchCounter++}`,
				round: -lRound,
				matchIndex: i
			});
		}

		if (lRound === 1) {
			// Wire pairs of W1 losers into each L1 match (top + bottom slot)
			for (let i = 0; i < numMatches; i++) {
				const w1a = firstRoundMatches[i * 2];
				const w1b = firstRoundMatches[i * 2 + 1];
				if (w1a) { w1a.loserNextMatchId = roundMatches[i].id; w1a.loserNextSlot = 'top'; }
				if (w1b) { w1b.loserNextMatchId = roundMatches[i].id; w1b.loserNextSlot = 'bottom'; }
			}
		} else if (lRound % 2 === 0) {
			// Even losers round: W losers drop in → top; L(prev) survivors → bottom.
			// Drop avoidance XOR mask (matches StartGG topology):
			//   Drop 1:        XOR (n-1)   — full reversal
			//   Even drops 2+: XOR (n/2-1) — reverse within halves
			//   Odd drops 3+:  XOR (n/2)   — swap halves
			const dropNumber = lRound / 2;
			const dropWinnersRound = dropNumber + 1;
			const winnersDropMatches = matches.filter((m) => m.round === dropWinnersRound);
			const dropCount = winnersDropMatches.length;
			for (let i = 0; i < numMatches; i++) {
				const prev = losersPrevMatches[i];
				if (prev) { prev.winnerNextMatchId = roundMatches[i].id; prev.winnerNextSlot = 'bottom'; }
				let wdIdx: number;
				if (dropCount <= 1) {
					wdIdx = 0;
				} else if (dropNumber === 1) {
					wdIdx = dropCount - 1 - i;
				} else if (dropNumber % 2 === 0) {
					wdIdx = i ^ ((dropCount >> 1) - 1);
				} else {
					wdIdx = i ^ (dropCount >> 1);
				}
				const wd = winnersDropMatches[wdIdx];
				if (wd) { wd.loserNextMatchId = roundMatches[i].id; wd.loserNextSlot = 'top'; }
			}
		} else {
			// Odd ≥ 3: pair up L(prev) survivors
			for (let i = 0; i < numMatches; i++) {
				const prev1 = losersPrevMatches[i * 2];
				const prev2 = losersPrevMatches[i * 2 + 1];
				if (prev1) { prev1.winnerNextMatchId = roundMatches[i].id; prev1.winnerNextSlot = 'top'; }
				if (prev2) { prev2.winnerNextMatchId = roundMatches[i].id; prev2.winnerNextSlot = 'bottom'; }
			}
		}

		matches.push(...roundMatches);
		losersPrevMatches = roundMatches;
	}

	// ── Grand Finals ──
	const gfMatch: BracketMatch = {
		id: `${name}-GF-${matchCounter++}`,
		round: winnersRounds + 1,
		matchIndex: 0
	};

	// Winners finals winner → GF top
	const wf = matches.filter((m) => m.round === winnersRounds);
	if (wf.length === 1) {
		wf[0].winnerNextMatchId = gfMatch.id;
		wf[0].winnerNextSlot = 'top';
	}

	// Losers finals winner → GF bottom
	if (losersPrevMatches.length === 1) {
		losersPrevMatches[0].winnerNextMatchId = gfMatch.id;
		losersPrevMatches[0].winnerNextSlot = 'bottom';
	}

	matches.push(gfMatch);

	// Auto-advance byes in first round
	for (const match of firstRoundMatches) {
		if (match.winnerId && match.winnerNextMatchId) {
			advancePlayer(matches, match);
		}
	}


	const bracketPlayers = sortedPlayers.map((p, i) => ({ entrantId: p.entrantId, seed: i + 1 }));

	const state: BracketState = {
		name,
		type: 'double_elimination',
		players: bracketPlayers,
		matches,
		currentRound: 1
	};

	if (split) {
		const seedOf = new Map(bracketPlayers.map((p) => [p.entrantId, p.seed]));
		state.matches = applyLosersStart(name, matches, seedOf, winnersCount);
		state.winnersCount = winnersCount;
		state.redemptionCutoffRound = computeRedemptionCutoffRound(state.matches);
	}

	return settings ? assignBracketStations(state, settings, name as 'main' | 'redemption') : state;
}

/**
 * Seat players so each opening set is between equals: Swiss within a group, in order.
 *
 * `items` come best first; `group` is higher for better groups (Swiss wins). Seats with
 * a bye (`singles`) go to the best items, as a bracket would give them. The rest pair the
 * way a Swiss round does: inside a group the best meets the worst it hasn't met (`clash`),
 * and an odd one out drops to meet the next group. Pairs then fill `pairs` (seat numbers,
 * strongest pair of seats first), the better player taking the top seat.
 */
export function seatByGroup<T>(
	items: T[],
	group: (t: T) => number,
	clash: (a: T, b: T) => boolean,
	pairs: [number, number][],
	singles: number[]
): Map<T, number> {
	const seatOf = new Map<T, number>();
	const sortedSingles = [...singles].sort((a, b) => a - b);
	sortedSingles.forEach((seat, i) => seatOf.set(items[i], seat));
	const rest = items.slice(sortedSingles.length);
	const groups: T[][] = [];
	for (const t of rest) {
		const last = groups.at(-1);
		if (last && group(last[0]) === group(t)) last.push(t);
		else groups.push([t]);
	}
	// Groups best first, keeping each group's own order (rest is already best first).
	groups.sort((a, b) => group(b[0]) - group(a[0]));
	const made: [T, T][] = [];
	const foldPair = (pool: T[]) => {
		while (pool.length >= 2) {
			const a = pool.shift()!;
			let k = pool.length - 1;
			while (k > 0 && clash(a, pool[k])) k--;
			if (clash(a, pool[k])) k = pool.length - 1; // nobody clean: take the fold anyway
			made.push([a, pool.splice(k, 1)[0]]);
		}
	};
	let floater: T | undefined;
	groups.forEach((g, gi) => {
		const pool = [...g];
		// Someone left over from the group above meets this group's best they haven't met.
		if (floater !== undefined) {
			const k = Math.max(0, pool.findIndex((t) => !clash(floater!, t)));
			made.push([floater, pool.splice(k, 1)[0]]);
			floater = undefined;
		}
		// An odd group sends its last player down to the next group.
		if (pool.length % 2 === 1 && gi < groups.length - 1) floater = pool.pop();
		foldPair(pool);
	});
	const seatPairs = [...pairs].map(([x, y]) => [Math.min(x, y), Math.max(x, y)] as const).sort((a, b) => a[0] - b[0]);
	made.forEach(([a, b], i) => {
		if (!seatPairs[i]) return;
		seatOf.set(a, seatPairs[i][0]);
		seatOf.set(b, seatPairs[i][1]);
	});
	return seatOf;
}

/**
 * Opening sets of a bracket by seed: which seeds meet in the first losers round, and which
 * losers-side seeds skip it. The layout depends only on the seeds, never on who has them.
 */
function openingLosersSeats(n: number, winnersCount: number | undefined, name: string): { pairs: [number, number][]; singles: number[] } {
	const stand = Array.from({ length: n }, (_, i) => ({ entrantId: `${HELD_SEAT}${i + 1}`, seed: i + 1 }));
	const layout = generateBracket(name, stand, [], undefined, undefined, winnersCount);
	const seatNum = (id: string) => Number(id.slice(HELD_SEAT.length));
	const pairs = layout.matches
		.filter((m) => m.round === -1 && !m.winnerId && m.topPlayerId && m.bottomPlayerId)
		.map((m) => [seatNum(m.topPlayerId!), seatNum(m.bottomPlayerId!)] as [number, number]);
	const inPairs = new Set(pairs.flat());
	const first = (winnersCount ?? 0) + 1;
	const singles = Array.from({ length: n - first + 1 }, (_, i) => first + i).filter((x) => !inPairs.has(x));
	return { pairs, singles };
}

/**
 * Split start: seed the losers side so its first round plays like one more Swiss round,
 * 0-3 against 0-3 and 1-2 against 1-2, instead of the best 1-2 against the worst 0-3
 * (#160 opened with Dokiume, 0-3, against Dantotto, 1-2). The winners side keeps the
 * standings order, moved only to dodge a rematch.
 */
export function orderLosersStartByRecord(
	players: { entrantId: string; seed: number }[],
	winnersCount: number,
	wins: Map<string, number>,
	met: Map<string, Set<string>>
): { entrantId: string; seed: number }[] {
	const n = players.length;
	if (winnersCount < 2 || winnersCount >= n) return players;
	const base = met.size ? orderAvoidingSplitRematches('main', players, [], winnersCount, met) : [...players].sort((a, b) => a.seed - b.seed);
	const losers = base.filter((p) => p.seed > winnersCount).map((p) => p.entrantId);
	const { pairs, singles } = openingLosersSeats(n, winnersCount, 'main');
	const seatOf = seatByGroup(
		losers,
		(id) => wins.get(id) ?? 0,
		(a, b) => !!met.get(a)?.has(b),
		pairs,
		singles
	);
	return base.map((p) => (p.seed > winnersCount ? { entrantId: p.entrantId, seed: seatOf.get(p.entrantId) ?? p.seed } : p))
		.sort((a, b) => a.seed - b.seed);
}

/**
 * Reorder seeds so a split-start bracket doesn't open with a set two players just played.
 *
 * Tries swapping one of the two with a nearby seed and keeps the closest swap that leaves
 * fewer repeats. Swaps never cross the winners/losers line, so who starts on which side
 * is still decided by the standings alone.
 */
function orderAvoidingSplitRematches(
	name: string,
	players: { entrantId: string; seed: number }[],
	allStandings: FinalStanding[],
	winnersCount: number,
	lastRoundOpponents: Map<string, string | Set<string>>
): { entrantId: string; seed: number }[] {
	const justPlayed = (a: string, b: string) => {
		const entry = lastRoundOpponents.get(a);
		return typeof entry === 'string' ? entry === b : !!entry?.has(b);
	};
	const renumber = (ids: string[]) => ids.map((entrantId, i) => ({ entrantId, seed: i + 1 }));
	const repeats = (ids: string[]) =>
		generateBracket(name, renumber(ids), allStandings, undefined, undefined, winnersCount).matches.filter(
			(m) => !m.winnerId && m.topPlayerId && m.bottomPlayerId && justPlayed(m.topPlayerId, m.bottomPlayerId)
		);

	let order = [...players].sort((a, b) => a.seed - b.seed).map((p) => p.entrantId);
	const startIdx = new Map(order.map((id, i) => [id, i]));
	// Swaps chain across passes; without a cap one player could slide far from their seed.
	const MAX_DRIFT = 3;
	let bad = repeats(order);
	for (let pass = 0; pass < 16 && bad.length > 0; pass++) {
		let improved: string[] | undefined;
		// Try each rematch in turn: one that cannot be moved must not stop the rest.
		tryPairs: for (const b of bad) {
			const pair = [b.topPlayerId!, b.bottomPlayerId!].map((id) => order.indexOf(id)).sort((x, y) => y - x);
			// Move the lower seed of the pair first, and as short a distance as possible.
			for (const delta of [1, -1, 2, -2, 3, -3]) {
				for (const idx of pair) {
					const other = idx + delta;
					if (other < 0 || other >= order.length || pair.includes(other)) continue;
					if (idx < winnersCount !== other < winnersCount) continue;
					if (Math.abs(other - startIdx.get(order[idx])!) > MAX_DRIFT || Math.abs(idx - startIdx.get(order[other])!) > MAX_DRIFT) continue;
					const candidate = [...order];
					[candidate[idx], candidate[other]] = [candidate[other], candidate[idx]];
					if (repeats(candidate).length < bad.length) { improved = candidate; break tryPairs; }
				}
			}
		}
		if (!improved) break;
		order = improved;
		bad = repeats(order);
	}
	return renumber(order);
}

/**
 * How many players a not-yet-decided match can still end up with: the ones already
 * seated plus every feeder that will still deliver one. A feeder delivers its winner
 * if it will have at least one player, and its loser only if it will have two.
 */
function liveInputs(allMatches: BracketMatch[], match: BracketMatch, memo: Map<string, number>): number {
	const cached = memo.get(match.id);
	if (cached !== undefined) return cached;
	// A seat held for a player still on their way counts as a player.
	let count = (match.topPlayerId || match.topPendingSeed ? 1 : 0) + (match.bottomPlayerId || match.bottomPendingSeed ? 1 : 0);
	for (const f of allMatches) {
		if (f.winnerId) continue; // already delivered whatever it had
		if (f.winnerNextMatchId === match.id && liveInputs(allMatches, f, memo) >= 1) count++;
		if (f.loserNextMatchId === match.id && liveInputs(allMatches, f, memo) === 2) count++;
	}
	memo.set(match.id, count);
	return count;
}

/**
 * Turn a full seeded bracket into a split start, mirroring how StartGG lays one out.
 *
 * StartGG treats a losers-side starter as someone who already lost the winners match
 * their seed would be expected to lose, so they sit in the losers slot that match feeds.
 * We get the same layout by playing the winners side out by seed until no match involves
 * a losers-side starter, then erasing those matches: they were never played, so they must
 * not show as results or count toward anyone's record.
 */
function applyLosersStart(
	name: string,
	matches: BracketMatch[],
	seedOf: Map<string, number>,
	winnersCount: number
): BracketMatch[] {
	const seed = (id?: string) => (id ? seedOf.get(id) ?? Infinity : Infinity);
	const gfRound = Math.max(...matches.map((m) => m.round));

	autoAdvanceByes(matches);
	for (;;) {
		const m = matches.find((x) =>
			x.round > 0 && x.round < gfRound && !x.winnerId && x.topPlayerId && x.bottomPlayerId &&
			(seed(x.topPlayerId) > winnersCount || seed(x.bottomPlayerId) > winnersCount)
		);
		if (!m) break;
		const winner = seed(m.topPlayerId) <= seed(m.bottomPlayerId) ? m.topPlayerId! : m.bottomPlayerId!;
		m.winnerId = winner;
		advancePlayer(matches, m);
		// Leave it looking like a bye for the player who stays in winners.
		m.topPlayerId = winner;
		m.bottomPlayerId = undefined;
		m.loserId = undefined;
		autoAdvanceByes(matches);
	}

	// Drop leading rounds on each side that hold no playable match, so round 1 is the
	// first round anyone actually plays.
	const memo = new Map<string, number>();
	const settled = (m: BracketMatch) => !!m.winnerId || liveInputs(matches, m, memo) === 0;
	let winnersDropped = 0;
	while (winnersDropped + 1 < gfRound - 1 && matches.filter((m) => m.round === winnersDropped + 1).every(settled)) {
		winnersDropped++;
	}
	const maxLosersRound = Math.max(0, ...matches.filter((m) => m.round < 0).map((m) => -m.round));
	let losersDropped = 0;
	while (losersDropped + 1 < maxLosersRound && matches.filter((m) => m.round === -(losersDropped + 1)).every(settled)) {
		losersDropped++;
	}

	const kept = matches.filter((m) => (m.round > 0 ? m.round > winnersDropped : -m.round > losersDropped));
	const idMap = new Map<string, string>();
	for (const m of kept) {
		const counter = m.id.slice(m.id.lastIndexOf('-') + 1);
		const round = m.round > 0 ? m.round - winnersDropped : m.round + losersDropped;
		const label = m.round === gfRound ? 'GF' : round > 0 ? `W${round}` : `L${-round}`;
		idMap.set(m.id, `${name}-${label}-${counter}`);
		m.round = round;
	}
	for (const m of kept) {
		m.id = idMap.get(m.id)!;
		if (m.winnerNextMatchId) m.winnerNextMatchId = idMap.get(m.winnerNextMatchId);
		if (m.loserNextMatchId) m.loserNextMatchId = idMap.get(m.loserNextMatchId);
	}
	return kept;
}

/**
 * Split start: the last losers round whose exits play redemption. Always round 2, at every
 * size: losers round 1 exits start in redemption losers and round 2 exits in redemption
 * winners. Going any later makes redemption wait a round and takes in players who have
 * already had three sets.
 */
function computeRedemptionCutoffRound(matches: BracketMatch[]): number | undefined {
	const rounds = new Set(matches.filter((m) => m.round < 0).map((m) => m.round));
	if (rounds.has(-2)) return -2;
	return rounds.has(-1) ? -1 : undefined;
}

export function placeInNextMatch(next: BracketMatch, playerId: string, preferredSlot: 'top' | 'bottom') {
	if (next.topPlayerId === playerId || next.bottomPlayerId === playerId) return;
	if (!next.topPlayerId && !next.bottomPlayerId) {
		if (preferredSlot === 'top') next.topPlayerId = playerId;
		else next.bottomPlayerId = playerId;
	} else if (!next.topPlayerId) {
		next.topPlayerId = playerId;
	} else if (!next.bottomPlayerId) {
		next.bottomPlayerId = playerId;
	}
}

function advancePlayer(allMatches: BracketMatch[], completedMatch: BracketMatch) {
	if (!completedMatch.winnerId) return;

	if (completedMatch.winnerNextMatchId) {
		const next = allMatches.find((m) => m.id === completedMatch.winnerNextMatchId);
		if (next) {
			placeInNextMatch(next, completedMatch.winnerId, completedMatch.winnerNextSlot ?? 'bottom');
		}
	}

	const loserId =
		completedMatch.topPlayerId === completedMatch.winnerId
			? completedMatch.bottomPlayerId
			: completedMatch.topPlayerId;

	if (loserId && completedMatch.loserNextMatchId) {
		const next = allMatches.find((m) => m.id === completedMatch.loserNextMatchId);
		if (next) {
			placeInNextMatch(next, loserId, completedMatch.loserNextSlot ?? 'bottom');
		}
		completedMatch.loserId = loserId;
	}
}

/**
 * After advancing players, auto-advance any match that has exactly one player
 * and whose empty slot will never be filled (all feeders for that slot have resolved).
 * Repeats until stable to handle cascading BYEs.
 */
export function autoAdvanceByes(allMatches: BracketMatch[]) {
	let changed = true;
	while (changed) {
		changed = false;
		for (const m of allMatches) {
			if (m.winnerId) continue;
			const hasTop = !!m.topPlayerId;
			const hasBot = !!m.bottomPlayerId;
			if (hasTop === hasBot) continue; // both filled (real match) or both empty (waiting)
			// A feeder with no winner only blocks this match if it can still send someone.
			// One that will never have players (both of its own feeders were byes) never
			// gets a winner, and waiting on it would strand this player.
			if (liveInputs(allMatches, m, new Map()) > 1) continue;
			m.winnerId = m.topPlayerId ?? m.bottomPlayerId;
			if (m.winnerId) {
				advancePlayer(allMatches, m);
				changed = true;
			}
		}
	}
}

export function reportBracketMatch(
	bracket: BracketState,
	matchId: string,
	winnerId: string,
	topCharacters?: string[],
	bottomCharacters?: string[],
	topScore?: number,
	bottomScore?: number,
	settings?: TournamentSettings,
	bracketName?: 'main' | 'redemption',
	otherBracketHasStream?: boolean,
	gameWinners?: ('top' | 'bottom')[],
	isDQ?: boolean,
	streamCountByPlayer?: Map<string, number>,
	mode?: TournamentMode,
	/** Stations the other bracket is playing on right now */
	otherBracketStations?: Set<number>
): BracketState {
	const updated = { ...bracket, matches: bracket.matches.map((m) => ({ ...m })) };
	const match = updated.matches.find((m) => m.id === matchId);
	if (!match) throw new Error(`Match ${matchId} not found`);

	match.winnerId = winnerId;
	match.reportedAt = Date.now();
	if (isDQ) {
		match.isDQ = true;
		match.topScore = undefined;
		match.bottomScore = undefined;
		match.topCharacters = undefined;
		match.bottomCharacters = undefined;
		match.gameWinners = undefined;
	} else {
		match.isDQ = false;
		if (topCharacters?.length) match.topCharacters = topCharacters;
		if (bottomCharacters?.length) match.bottomCharacters = bottomCharacters;
		if (topScore !== undefined) match.topScore = topScore;
		if (bottomScore !== undefined) match.bottomScore = bottomScore;
		if (gameWinners?.length) match.gameWinners = gameWinners;
	}

	advancePlayer(updated.matches, match);
	autoAdvanceByes(updated.matches);

	// Defensive: detect duplicate-player in any match and clear the duplicate.
	// This should never happen with correct advancement logic; if it does, it means
	// a feeder advancement put the same player in both slots of a downstream match.
	for (const m of updated.matches) {
		if (m.topPlayerId && m.bottomPlayerId && m.topPlayerId === m.bottomPlayerId) {
			console.error(`[bracket] DUPLICATE PLAYER in ${m.id}: ${m.topPlayerId} vs itself — clearing bottom slot + winnerId`);
			m.bottomPlayerId = undefined;
			m.winnerId = undefined;
			m.topScore = undefined;
			m.bottomScore = undefined;
		}
	}

	// Grand Finals Reset logic
	const maxRound = Math.max(...updated.matches.filter((m) => !m.id.includes('-GFR-')).map((m) => m.round));
	const isGF = match.round === maxRound && !match.id.includes('-GFR-');
	const isGFReset = match.id.includes('-GFR-');

	// If GF is re-reported with winners finalist (top) winning, remove the reset match
	if (isGF && winnerId === match.topPlayerId) {
		const resetIdx = updated.matches.findIndex((m) => m.id.includes('-GFR-'));
		if (resetIdx >= 0) {
			updated.matches.splice(resetIdx, 1);
			match.winnerNextMatchId = undefined;
			match.winnerNextSlot = undefined;
			match.loserNextMatchId = undefined;
			match.loserNextSlot = undefined;
		}
	}

	// If GF bottom-slot player (losers finalist) wins, create reset match
	if (isGF && !isGFReset && winnerId === match.bottomPlayerId) {
		const resetExists = updated.matches.some((m) => m.id.includes('-GFR-'));
		if (!resetExists) {
			const resetMatch: BracketMatch = {
				id: `${bracket.name}-GFR-0`,
				round: maxRound + 1,
				matchIndex: 0,
				topPlayerId: match.topPlayerId,
				bottomPlayerId: match.bottomPlayerId
			};
			updated.matches.push(resetMatch);
			match.winnerNextMatchId = resetMatch.id;
			match.winnerNextSlot = 'bottom';
			match.loserNextMatchId = resetMatch.id;
			match.loserNextSlot = 'top';
		}
	}

	return settings ? assignBracketStations(updated, settings, bracketName, otherBracketHasStream, streamCountByPlayer, otherBracketStations, mode) : updated;
}

function optimizeBracketArrangement(
	players: { entrantId: string; seed: number }[],
	allStandings: FinalStanding[]
): { entrantId: string; seed: number }[] {
	const standingMap = new Map(allStandings.map((s) => [s.entrantId, s]));
	let best = [...players];
	let bestRematches = countBracketRematches(best, standingMap);

	if (bestRematches === 0) return best;

	// Try adjacent swaps
	for (let i = 0; i < players.length - 1; i++) {
		const test = [...best];
		[test[i], test[i + 1]] = [test[i + 1], test[i]];
		const count = countBracketRematches(test, standingMap);
		if (count < bestRematches) {
			best = test;
			bestRematches = count;
		}
	}

	// Try wider swaps if still have rematches
	if (bestRematches > 0) {
		for (let i = 0; i < players.length; i++) {
			for (let j = i + 2; j < Math.min(i + 5, players.length); j++) {
				const test = [...best];
				[test[i], test[j]] = [test[j], test[i]];
				const count = countBracketRematches(test, standingMap);
				if (count < bestRematches) {
					best = test;
					bestRematches = count;
					if (bestRematches === 0) return best;
				}
			}
		}
	}

	return best;
}

function countBracketRematches(
	players: { entrantId: string }[],
	standingMap: Map<string, FinalStanding>
): number {
	let count = 0;
	const n = players.length;
	for (let i = 0; i < Math.floor(n / 2); i++) {
		const p1 = players[i];
		const p2 = players[n - 1 - i];
		if (!p1 || !p2) continue;
		// We don't have opponent data in FinalStanding directly, so skip for now
		// This would need the full standings with opponent lists
		// For the port, we rely on the Swiss engine's rematch tracking
	}
	return count;
}

// ── Gauntlet mode helpers ───────────────────────────────────────────────

/**
 * Compute each player's W-L record from completed bracket matches.
 */
export function computeBracketRecords(
	matches: BracketMatch[]
): Map<string, { wins: number; losses: number }> {
	const records = new Map<string, { wins: number; losses: number }>();

	function ensure(id: string) {
		if (!records.has(id)) records.set(id, { wins: 0, losses: 0 });
		return records.get(id)!;
	}

	for (const m of matches) {
		if (!m.winnerId || !m.topPlayerId || !m.bottomPlayerId) continue;
		// Skip BYE auto-advances (one slot empty)
		if (m.topPlayerId === m.bottomPlayerId) continue;

		const loserId = m.topPlayerId === m.winnerId ? m.bottomPlayerId : m.topPlayerId;
		ensure(m.winnerId).wins++;
		ensure(loserId).losses++;
	}

	return records;
}

/**
 * Collect players eliminated from a bracket (lost with no loserNextMatchId = terminal loss).
 * Returns a list of entrant IDs that have been eliminated.
 */
export function getEliminatedPlayers(matches: BracketMatch[]): string[] {
	const eliminated: string[] = [];
	for (const m of matches) {
		if (!m.winnerId) continue;
		const loserId = m.topPlayerId === m.winnerId ? m.bottomPlayerId : m.topPlayerId;
		if (!loserId) continue;
		// Terminal loss: losers side match with no loser route out, OR any match without loserNextMatchId
		// where the loser has nowhere to go (already in losers or GF).
		if (!m.loserNextMatchId) {
			eliminated.push(loserId);
		}
	}
	return eliminated;
}

/** Sets of main's losers rounds 1 and 2 that are actually played (not byes). */
function playedEarlyLosersSets(main: BracketState): BracketMatch[] {
	const cutoff = main.redemptionCutoffRound ?? -1;
	const memo = new Map<string, number>();
	return main.matches.filter((m) => {
		if (m.round >= 0 || m.round < cutoff) return false;
		if (m.winnerId) return !!(m.topPlayerId && m.bottomPlayerId);
		return liveInputs(main.matches, m, memo) === 2;
	});
}

/**
 * Split-start main bracket: the redemption seed each early losers set feeds.
 *
 * Everyone who loses in main losers round 1 starts in redemption losers and everyone who
 * loses in round 2 starts in redemption winners, so the size and the sides are fixed the
 * moment main is generated. Seeds go to sets, not to players: within each side, in order
 * of the seed expected to lose that set if favourites win everywhere. That is what lets a
 * player be seated the moment their own set ends, without waiting for the rest of the round.
 */
function planSplitRedemption(
	main: BracketState,
	met?: Map<string, Set<string>>,
	wins?: Map<string, number>
): { seed: number; fromMatchId: string }[] {
	const cutoff = main.redemptionCutoffRound ?? -1;
	const sets = playedEarlyLosersSets(main);
	const seedOf = new Map(main.players.map((p) => [p.entrantId, p.seed]));

	// Who would lose each set if the better seed always won, from an unplayed copy of main.
	let projected: BracketState = generateBracket('main', main.players, [], undefined, undefined, main.winnersCount);
	const expectedLoserSeed = new Map<string, number>();
	for (let guard = 0; guard < 500; guard++) {
		const m = projected.matches.find((x) => x.topPlayerId && x.bottomPlayerId && !x.winnerId);
		if (!m) break;
		const top = seedOf.get(m.topPlayerId!) ?? 999, bottom = seedOf.get(m.bottomPlayerId!) ?? 999;
		expectedLoserSeed.set(m.id, Math.max(top, bottom));
		projected = reportBracketMatch(projected, m.id, top <= bottom ? m.topPlayerId! : m.bottomPlayerId!);
	}

	const startsInWinners = (m: BracketMatch) => cutoff < -1 && m.round === cutoff;
	const plan = [...sets]
		.sort((a, b) =>
			Number(startsInWinners(b)) - Number(startsInWinners(a)) ||
			(expectedLoserSeed.get(a.id) ?? 999) - (expectedLoserSeed.get(b.id) ?? 999) ||
			a.matchIndex - b.matchIndex
		)
		.map((m, i) => ({ seed: i + 1, fromMatchId: m.id }));
	const side = new Map(sets.map((m) => [m.id, startsInWinners(m)]));
	const byRecord = wins?.size ? seatRedemptionLosersByRecord(main, plan, side, seedOf, wins, met ?? new Map()) : plan;
	if (!met?.size) return byRecord;
	// Seats already paired by record keep their pairing: only the winners side moves here.
	return planAvoidingSwissRematches(main, byRecord, side, seedOf, met, byRecord !== plan);
}

/**
 * Redemption's losers side opens like one more Swiss round: the seats fed by main losers
 * round 1 are paired by the Swiss record of the player likely to arrive (the worse seed of
 * that main set), so 0-4 meets 0-4 and 1-3 meets 1-3. The winners side is left as it is,
 * since who arrives there depends on two sets still to be played.
 */
function seatRedemptionLosersByRecord(
	main: BracketState,
	plan: { seed: number; fromMatchId: string }[],
	side: Map<string, boolean>,
	seedOf: Map<string, number>,
	wins: Map<string, number>,
	met: Map<string, Set<string>>
): { seed: number; fromMatchId: string }[] {
	const inWinners = plan.filter((a) => side.get(a.fromMatchId)).length;
	if (inWinners < 2 || inWinners >= plan.length) return plan;
	const byId = new Map(main.matches.map((m) => [m.id, m]));
	const likelyLoser = (fromMatchId: string) => {
		const m = byId.get(fromMatchId);
		if (!m?.topPlayerId || !m.bottomPlayerId) return undefined;
		return (seedOf.get(m.topPlayerId) ?? 999) > (seedOf.get(m.bottomPlayerId) ?? 999) ? m.topPlayerId : m.bottomPlayerId;
	};
	const losersSide = plan.filter((a) => !side.get(a.fromMatchId));
	// Only when every one of those main sets already has its two players.
	if (losersSide.some((a) => !likelyLoser(a.fromMatchId))) return plan;
	const { pairs, singles } = openingLosersSeats(plan.length, inWinners, 'redemption');
	// Best first, as seatByGroup expects: most Swiss wins, then the better main seed.
	const ranked = losersSide.map((a) => a.fromMatchId).sort((x, y) =>
		(wins.get(likelyLoser(y)!) ?? 0) - (wins.get(likelyLoser(x)!) ?? 0) ||
		(seedOf.get(likelyLoser(x)!) ?? 999) - (seedOf.get(likelyLoser(y)!) ?? 999));
	const seatOf = seatByGroup(
		ranked,
		(id) => wins.get(likelyLoser(id)!) ?? 0,
		(x, y) => !!met.get(likelyLoser(x)!)?.has(likelyLoser(y)!),
		pairs,
		singles
	);
	return plan
		.map((a) => (side.get(a.fromMatchId) ? a : { seed: seatOf.get(a.fromMatchId) ?? a.seed, fromMatchId: a.fromMatchId }))
		.sort((a, b) => a.seed - b.seed);
}

/**
 * Rearrange which main set feeds which redemption seat so that the players likely to
 * arrive don't open redemption against someone they met in Swiss (#160 opened redemption
 * losers with four of those, Dokiume v Momonokill among them).
 *
 * Only sets whose two players are already known count, which is every set a player starts
 * main losers in; and the likelier loser (the worse seed) counts for more. A set only trades
 * seats with one on the same redemption side, at most two seeds away, so the seeding still
 * follows who was expected to go out first.
 */
function planAvoidingSwissRematches(
	main: BracketState,
	plan: { seed: number; fromMatchId: string }[],
	side: Map<string, boolean>,
	seedOf: Map<string, number>,
	met: Map<string, Set<string>>,
	winnersSideOnly = false
): { seed: number; fromMatchId: string }[] {
	const byId = new Map(main.matches.map((m) => [m.id, m]));
	const likelyLosers = (fromMatchId: string): [string, number][] => {
		const m = byId.get(fromMatchId);
		if (!m?.topPlayerId || !m.bottomPlayerId) return [];
		const [fav, dog] = (seedOf.get(m.topPlayerId) ?? 999) <= (seedOf.get(m.bottomPlayerId) ?? 999)
			? [m.topPlayerId, m.bottomPlayerId] : [m.bottomPlayerId, m.topPlayerId];
		return [[dog, 0.75], [fav, 0.25]];
	};
	const inWinners = plan.filter((a) => side.get(a.fromMatchId)).length;
	const winnersCount = inWinners >= 2 && inWinners < plan.length ? inWinners : undefined;
	// Which seeds open redemption against each other: the layout depends only on the seeds.
	const layout = generateBracket('redemption', plan.map((a) => ({ entrantId: `${HELD_SEAT}${a.seed}`, seed: a.seed })), [], undefined, undefined, winnersCount);
	const openers = layout.matches
		.filter((m) => !m.winnerId && m.topPlayerId && m.bottomPlayerId)
		.map((m) => [Number(m.topPlayerId!.slice(HELD_SEAT.length)), Number(m.bottomPlayerId!.slice(HELD_SEAT.length))] as const);

	const order = plan.map((a) => a.fromMatchId); // order[seed - 1] feeds that seed
	const risk = () => {
		let total = 0;
		for (const [a, b] of openers) {
			for (const [p, wp] of likelyLosers(order[a - 1])) {
				for (const [q, wq] of likelyLosers(order[b - 1])) if (met.get(p)?.has(q)) total += wp * wq;
			}
		}
		return total;
	};
	const start = new Map(order.map((id, i) => [id, i]));
	let current = risk();
	for (let step = 0; step < order.length && current > 0; step++) {
		let best: { i: number; j: number; r: number } | undefined;
		for (let i = 0; i < order.length; i++) {
			for (let j = i + 1; j <= Math.min(order.length - 1, i + 2); j++) {
				if (side.get(order[i]) !== side.get(order[j])) continue;
				if (winnersSideOnly && !side.get(order[i])) continue;
				if (Math.abs(j - start.get(order[i])!) > 2 || Math.abs(i - start.get(order[j])!) > 2) continue;
				[order[i], order[j]] = [order[j], order[i]];
				const r = risk();
				[order[i], order[j]] = [order[j], order[i]];
				if (r < current - 1e-9 && (!best || r < best.r - 1e-9)) best = { i, j, r };
			}
		}
		if (!best) break;
		[order[best.i], order[best.j]] = [order[best.j], order[best.i]];
		current = best.r;
	}
	return order.map((fromMatchId, i) => ({ seed: i + 1, fromMatchId }));
}

/** Each player's Swiss wins, from the final standings. */
export function swissWins(standings: FinalStanding[] | undefined): Map<string, number> {
	return new Map((standings ?? []).map((s) => [s.entrantId, s.wins]));
}

/** Everyone each player met in the finished Swiss rounds, both ways round. */
export function swissOpponents(rounds: SwissRound[]): Map<string, Set<string>> {
	const met = new Map<string, Set<string>>();
	for (const r of rounds.filter((x) => x.status === 'completed')) {
		for (const m of r.matches) {
			if (!m.topPlayerId || !m.bottomPlayerId) continue;
			for (const [a, b] of [[m.topPlayerId, m.bottomPlayerId], [m.bottomPlayerId, m.topPlayerId]]) {
				if (!met.has(a)) met.set(a, new Set());
				met.get(a)!.add(b);
			}
		}
	}
	return met;
}

const HELD_SEAT = 'seat-';

/**
 * Split-start main bracket: build redemption up front with every seat held for a player
 * who is still to go out of main. `seatSplitRedemptionArrivals` fills the seats.
 */
export function prebuildSplitRedemption(
	main: BracketState,
	met?: Map<string, Set<string>>,
	wins?: Map<string, number>
): BracketState {
	const plan = planSplitRedemption(main, met, wins);
	const cutoff = main.redemptionCutoffRound ?? -1;
	const round = new Map(main.matches.map((m) => [m.id, m.round]));
	const inWinners = cutoff < -1 ? plan.filter((a) => round.get(a.fromMatchId) === cutoff).length : 0;
	// Everyone on one side is just an ordinary bracket.
	const winnersCount = inWinners >= 2 && inWinners < plan.length ? inWinners : undefined;

	// Lay the bracket out as if everyone were already here, then empty it again: byes
	// that the full field would get must not be taken until the player actually arrives.
	const stand = plan.map((a) => ({ entrantId: `${HELD_SEAT}${a.seed}`, seed: a.seed }));
	const full = generateBracket('redemption', stand, [], undefined, undefined, winnersCount);
	const advancedInto = new Set<string>();
	for (const m of full.matches) {
		if (m.winnerId && m.winnerNextMatchId) advancedInto.add(`${m.winnerNextMatchId}:${m.winnerId}`);
	}
	const matches = full.matches.map((m) => {
		const out: BracketMatch = { ...m, topPlayerId: undefined, bottomPlayerId: undefined, winnerId: undefined, loserId: undefined };
		for (const side of ['top', 'bottom'] as const) {
			const id = side === 'top' ? m.topPlayerId : m.bottomPlayerId;
			// Only the seat a player starts in is held; where a bye carried them is worked out again later.
			if (!id || advancedInto.has(`${m.id}:${id}`)) continue;
			const seed = Number(id.slice(HELD_SEAT.length));
			if (side === 'top') out.topPendingSeed = seed; else out.bottomPendingSeed = seed;
		}
		return out;
	});
	// Winners-side opening sets wait for their players, whose records can't be planned for.
	const seatOnArrival = winnersCount !== undefined && wins
		? {
			matchIds: matches.filter((m) => m.round > 0 && m.topPendingSeed !== undefined && m.bottomPendingSeed !== undefined).map((m) => m.id),
			wins: Object.fromEntries(wins),
			met: [...(met ?? new Map<string, Set<string>>())].flatMap(([a, set]) => [...set].filter((b) => a < b).map((b) => `${a}|${b}`))
		}
		: undefined;
	return {
		...full, players: [], matches, winnersCount, redemptionCutoffRound: undefined, arrivals: plan,
		...(seatOnArrival?.matchIds.length ? { seatOnArrival } : {})
	};
}

/**
 * Seats for the players main has just sent to redemption's winners side: each joins a
 * waiting player with the same record tonight (not a Swiss opponent), or else opens an empty
 * set to wait for one. Only when no one of their record can still come does a player take
 * the closest record instead. Done by swapping which main set each held seat waits for,
 * so every seat still names where its player comes from.
 */
function chooseArrivalSeats(main: BracketState, redemption: BracketState, matches: BracketMatch[], arrivals: { seed: number; fromMatchId: string; entrantId?: string }[]): void {
	const how = redemption.seatOnArrival;
	if (!how) return;
	const mainById = new Map(main.matches.map((m) => [m.id, m]));
	const loserOf = (id: string) => {
		const m = mainById.get(id);
		if (!m?.winnerId || !m.topPlayerId || !m.bottomPlayerId) return undefined;
		return m.winnerId === m.topPlayerId ? m.bottomPlayerId : m.topPlayerId;
	};
	const sets = how.matchIds.map((id) => matches.find((m) => m.id === id)).filter(Boolean) as BracketMatch[];
	const seedsOf = (m: BracketMatch) => {
		const own = arrivals.filter((a) => a.seed === m.topPendingSeed || a.seed === m.bottomPendingSeed || (a.entrantId && (a.entrantId === m.topPlayerId || a.entrantId === m.bottomPlayerId)));
		return own.map((a) => a.seed);
	};
	const setSeeds = new Map(sets.map((m) => [m.id, seedsOf(m)]));
	const floating = new Set([...setSeeds.values()].flat());
	const bySeed = new Map(arrivals.map((a) => [a.seed, a]));
	// Who sits in each seat now, counting the ones chosen in this call.
	const sitting = new Map<number, string>();
	for (const a of arrivals) if (a.entrantId) sitting.set(a.seed, a.entrantId);
	// Seats chosen live, being replayed by an undo: held for who sat there.
	const pinned = how.pinned ?? {};
	for (const a of arrivals) if (!a.entrantId && pinned[a.fromMatchId]) sitting.set(a.seed, pinned[a.fromMatchId]);

	// Wins tonight, Swiss and main together: the record a Swiss round would pair on. A 2-1
	// out of winners and a 1-2 who won a losers set have both won twice.
	const mainWins = new Map<string, number>();
	for (const m of main.matches) {
		if (m.winnerId && m.topPlayerId && m.bottomPlayerId) mainWins.set(m.winnerId, (mainWins.get(m.winnerId) ?? 0) + 1);
	}
	const wins = (id: string) => (how.wins[id] ?? 0) + (mainWins.get(id) ?? 0);
	const met = new Set(how.met);
	const haveMet = (a: string, b: string) => met.has(a < b ? `${a}|${b}` : `${b}|${a}`);
	// Records the still-open sources could send: both players of a set being played, or anything.
	const couldStillCome = (record: number, except: number) => arrivals.some((a) => {
		if (!floating.has(a.seed) || sitting.has(a.seed) || a.seed === except) return false;
		const out = loserOf(a.fromMatchId);
		if (out) return wins(out) === record; // decided, seated later in this same call
		const m = mainById.get(a.fromMatchId);
		if (!m?.topPlayerId || !m.bottomPlayerId) return true;
		return wins(m.topPlayerId) === record || wins(m.bottomPlayerId) === record;
	});

	// In the order they went out. A swap moves a source to another seat, so look each up afresh.
	const fresh = arrivals
		.filter((a) => floating.has(a.seed) && !a.entrantId && loserOf(a.fromMatchId) && !pinned[a.fromMatchId])
		.map((a) => a.fromMatchId)
		.sort((a, b) => (mainById.get(a)!.reportedAt ?? 0) - (mainById.get(b)!.reportedAt ?? 0));
	for (const source of fresh) {
		const arrival = arrivals.find((a) => a.fromMatchId === source)!;
		const who = loserOf(arrival.fromMatchId)!;
		const r = wins(who);
		const lone: { seat: number; with: string }[] = [];
		const empty: number[] = [];
		for (const seeds of setSeeds.values()) {
			const taken = seeds.filter((s) => sitting.has(s));
			const open = seeds.filter((s) => !sitting.has(s));
			if (taken.length === 1 && open.length === 1) lone.push({ seat: open[0], with: sitting.get(taken[0])! });
			else if (taken.length === 0 && open.length) empty.push(Math.min(...open));
		}
		const closest = (xs: typeof lone) => [...xs].sort((a, b) =>
			Number(haveMet(who, a.with)) - Number(haveMet(who, b.with)) || Math.abs(wins(a.with) - r) - Math.abs(wins(b.with) - r))[0];
		const same = lone.find((l) => wins(l.with) === r && !haveMet(who, l.with));
		// Someone who can't get their record any more, unless they're a Swiss opponent and an empty set is free.
		const stuck = lone.filter((l) => (!couldStillCome(wins(l.with), arrival.seed) || !couldStillCome(r, arrival.seed)) && !(empty.length && haveMet(who, l.with)));
		const seat = same?.seat ?? (stuck.length ? closest(stuck)!.seat : empty.length ? empty[0] : lone.length ? closest(lone)!.seat : arrival.seed);
		if (seat !== arrival.seed) {
			const other = bySeed.get(seat)!;
			[other.fromMatchId, arrival.fromMatchId] = [arrival.fromMatchId, other.fromMatchId];
		}
		sitting.set(seat, who);
	}
}

/**
 * Seat everyone main has sent over since the last call. Safe to call any number of
 * times and on any copy of the two brackets: it only ever looks at main's results.
 * A corrected main result swaps the player in their seat, as long as the player who was
 * wrongly seated hasn't played a redemption set yet.
 */
export function seatSplitRedemptionArrivals(
	main: BracketState,
	redemption: BracketState
): { bracket: BracketState; seated: number; conflicts: string[] } {
	if (!redemption.arrivals) return { bracket: redemption, seated: 0, conflicts: [] };
	const mainById = new Map(main.matches.map((m) => [m.id, m]));
	const matches = redemption.matches.map((m) => ({ ...m }));
	const arrivals = redemption.arrivals.map((a) => ({ ...a }));
	let players = [...redemption.players];
	const conflicts: string[] = [];
	let seated = 0;
	chooseArrivalSeats(main, redemption, matches, arrivals);

	for (const arrival of arrivals) {
		const from = mainById.get(arrival.fromMatchId);
		if (!from?.winnerId || !from.topPlayerId || !from.bottomPlayerId) continue;
		const loserId = from.winnerId === from.topPlayerId ? from.bottomPlayerId : from.topPlayerId;
		if (arrival.entrantId === loserId) continue;

		if (!arrival.entrantId) {
			const seat = matches.find((m) => m.topPendingSeed === arrival.seed || m.bottomPendingSeed === arrival.seed);
			if (!seat) continue;
			if (seat.topPendingSeed === arrival.seed) { seat.topPlayerId = loserId; seat.topPendingSeed = undefined; }
			else { seat.bottomPlayerId = loserId; seat.bottomPendingSeed = undefined; }
		} else {
			// The main result was corrected and someone else lost.
			const wrong = arrival.entrantId;
			const hasPlayed = matches.some((m) => m.winnerId && m.topPlayerId && m.bottomPlayerId && (m.topPlayerId === wrong || m.bottomPlayerId === wrong));
			if (hasPlayed) { conflicts.push(arrival.fromMatchId); continue; }
			for (const m of matches) {
				if (m.topPlayerId === wrong) m.topPlayerId = loserId;
				if (m.bottomPlayerId === wrong) m.bottomPlayerId = loserId;
				if (m.winnerId === wrong) m.winnerId = loserId;
			}
			players = players.filter((p) => p.entrantId !== wrong);
		}
		arrival.entrantId = loserId;
		players.push({ entrantId: loserId, seed: arrival.seed });
		seated++;
	}
	if (!seated) return { bracket: redemption, seated: 0, conflicts };
	autoAdvanceByes(matches);
	players.sort((a, b) => a.seed - b.seed);
	return { bracket: { ...redemption, players, matches, arrivals }, seated, conflicts };
}

/** True while a redemption bracket still has seats waiting for players from main. */
export function isAwaitingArrivals(bracket: BracketState | undefined): boolean {
	return !!bracket?.arrivals?.some((a) => !a.entrantId);
}

/**
 * Split-start main bracket: redemption can be built once every losers match up to the
 * cutoff round is decided.
 */
export function isSplitRedemptionReady(main: BracketState): boolean {
	const cutoff = main.redemptionCutoffRound;
	if (cutoff === undefined) return false;
	const memo = new Map<string, number>();
	return main.matches
		.filter((m) => m.round < 0 && m.round >= cutoff)
		.every((m) => !!m.winnerId || liveInputs(main.matches, m, memo) === 0);
}

/** Redemption for a split-start main bracket, with everyone main has sent over so far seated. */
export function generateSplitRedemption(
	main: BracketState,
	settings?: TournamentSettings,
	mainOccupiedStations?: Set<number>
): BracketState {
	const { bracket } = seatSplitRedemptionArrivals(main, prebuildSplitRedemption(main));
	if (!settings) return bracket;
	return assignBracketStations(bracket, settings, 'redemption', false, undefined, mainOccupiedStations);
}

/**
 * Check if all LR1 and LR2 matches are complete (i.e. all 0-2 and 1-2 players are known).
 */
export function isGauntletRedemptionReady(matches: BracketMatch[]): boolean {
	const lr1 = matches.filter((m) => m.round === -1);
	const lr2 = matches.filter((m) => m.round === -2);
	if (lr1.length === 0) return false;
	// LR1 done = all 0-2 players known; LR2 done = all 1-2 players known
	const lr1Done = lr1.every((m) => m.winnerId);
	const lr2Done = lr2.length === 0 || lr2.every((m) => m.winnerId);
	return lr1Done && lr2Done;
}

/**
 * Build the redemption bracket for gauntlet mode.
 * Seeds by: bracket W-L (0-2 behind 1-2), then initial seed.
 * Uses main bracket opponent history for rematch avoidance in R1.
 */
export function generateGauntletRedemption(
	mainMatches: BracketMatch[],
	entrants: Entrant[],
	settings?: TournamentSettings,
	mainOccupiedStations?: Set<number>
): BracketState {
	const records = computeBracketRecords(mainMatches);
	const eliminated = getEliminatedPlayers(mainMatches);
	const entrantMap = new Map(entrants.map((e) => [e.id, e]));

	// Filter to 0-2 and 1-2 only
	const redemptionIds = eliminated.filter((id) => {
		const r = records.get(id);
		if (!r) return false;
		return (r.wins === 0 && r.losses === 2) || (r.wins === 1 && r.losses === 2);
	});

	// Sort: 1-2 players first (they did better), then 0-2. Within each group, by initial seed.
	const sorted = redemptionIds
		.map((id) => ({
			entrantId: id,
			record: records.get(id)!,
			initialSeed: entrantMap.get(id)?.initialSeed ?? 999
		}))
		.sort((a, b) => {
			if (a.record.wins !== b.record.wins) return b.record.wins - a.record.wins;
			return a.initialSeed - b.initialSeed;
		});

	const players = sorted.map((s, i) => ({ entrantId: s.entrantId, seed: i + 1 }));

	// Build opponent map from main bracket for rematch avoidance (all opponents, not just last)
	const mainOpponents = new Map<string, Set<string>>();
	for (const m of mainMatches) {
		if (!m.winnerId || !m.topPlayerId || !m.bottomPlayerId) continue;
		if (m.topPlayerId === m.bottomPlayerId) continue;
		if (!mainOpponents.has(m.topPlayerId)) mainOpponents.set(m.topPlayerId, new Set());
		if (!mainOpponents.has(m.bottomPlayerId)) mainOpponents.set(m.bottomPlayerId, new Set());
		mainOpponents.get(m.topPlayerId)!.add(m.bottomPlayerId);
		mainOpponents.get(m.bottomPlayerId)!.add(m.topPlayerId);
	}

	// Build fake FinalStanding array for generateBracket compatibility
	const fakeStandings: FinalStanding[] = sorted.map((s, i) => ({
		rank: i + 1,
		entrantId: s.entrantId,
		gamerTag: entrantMap.get(s.entrantId)?.gamerTag ?? '',
		wins: s.record.wins,
		losses: s.record.losses,
		initialSeed: s.initialSeed,
		totalScore: 0,
		basePoints: 0,
		winPoints: 0,
		lossPoints: 0,
		cinderellaBonus: 0,
		expectedWins: 0,
		winsAboveExpected: 0,
		bracket: 'redemption' as const
	}));

	// Generate bracket without station assignment, then assign stations with cross-bracket awareness
	const bracket = generateBracket('redemption', players, fakeStandings, undefined, mainOpponents);
	if (!settings) return bracket;
	return assignBracketStations(bracket, settings, 'redemption', false, undefined, mainOccupiedStations);
}
