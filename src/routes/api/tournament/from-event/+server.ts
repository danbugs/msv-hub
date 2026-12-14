import type { RequestHandler } from './$types';
import { saveTournament, restoreAttendance, saveSeatedRecord } from '$lib/server/store';
import { calculateRecommendedRounds, generateBracket, assignBracketStations } from '$lib/server/swiss';
import {
	gql,
	EVENT_BY_SLUG_QUERY,
	EVENT_PHASES_QUERY,
	TOURNAMENT_QUERY,
	UPDATE_PHASE_SEEDING_MUTATION,
	fetchPhaseSeedsWithTags,
	fetchPhaseSeeds,
	fetchPhaseGroups,
	extractPlayerId
} from '$lib/server/startgg';
import type { TournamentState, TournamentMode, Entrant, FinalStanding } from '$lib/types/tournament';
import { isShortSwissMode } from '$lib/modes';

/** POST — create a tournament from an existing StartGG event's seedings */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

	const body = await request.json();
	const { eventSlug, numStations, streamStation, numRounds: numRoundsOverride, mode: modeParam, overrideSeeds } = body as {
		eventSlug: string;
		numStations: number;
		streamStation?: number;
		numRounds?: number;
		mode?: TournamentMode;
		overrideSeeds?: { seedNum: number; gamerTag: string; playerId?: number }[];
	};

	if (!eventSlug || !numStations) {
		return Response.json({ error: 'eventSlug and numStations are required' }, { status: 400 });
	}

	// Normalise: strip URL prefix, trailing UI pages, trim slashes
	const slug = eventSlug
		.replace(/^https?:\/\/[^/]+\//i, '')
		.replace(/\/(details|brackets|standings|sets|attendees)\b.*$/i, '')
		.replace(/^\/+|\/+$/g, '');

	const mode = modeParam ?? 'default';

	let resolvedSlug = slug;
	let eventId: number;
	let eventName: string;

	if (slug.includes('/event/')) {
		// Direct event slug provided
		const eventData = await gql<{ event: { id: number; name: string } }>(EVENT_BY_SLUG_QUERY, { slug });
		if (!eventData?.event) {
			return Response.json({ error: `Event not found: ${slug}` }, { status: 404 });
		}
		eventId = eventData.event.id;
		eventName = eventData.event.name;
	} else {
		// Tournament-only slug — discover events automatically
		const tournSlug = slug.match(/tournament\/([^/]+)/)?.[1] ?? slug.replace(/^tournament\//, '');
		const tData = await gql<{ tournament: { events: { id: number; name: string; slug: string; numEntrants: number }[] } }>(
			TOURNAMENT_QUERY, { slug: tournSlug }
		);
		const events = tData?.tournament?.events ?? [];
		if (!events.length) {
			return Response.json({ error: `No events found for tournament: ${tournSlug}` }, { status: 404 });
		}

		let target: { id: number; name: string; slug: string } | undefined;
		if (mode === 'gauntlet') {
			target = events.find((e) => /main/i.test(e.name));
		} else {
			target = events.find((e) => /swiss/i.test(e.name));
		}
		if (!target) {
			target = events.find((e) => (e.numEntrants ?? 0) > 0) ?? events[0];
		}

		eventId = target.id;
		eventName = target.name;
		resolvedSlug = target.slug;
	}

	// Get first phase
	const phaseData = await gql<{ event: { phases: { id: number; name: string; numSeeds: number }[] } }>(
		EVENT_PHASES_QUERY, { eventId }
	);
	const phases = phaseData?.event?.phases ?? [];
	if (!phases.length) {
		return Response.json({ error: 'No phases found in this event' }, { status: 404 });
	}
	const phaseId = phases[0].id;

	// Fetch raw seeds (needed for entrant IDs regardless of override).
	let sgSeeds = await fetchPhaseSeeds(phaseId).catch(() => [] as Awaited<ReturnType<typeof fetchPhaseSeeds>>);

	// Build playerId → seedId/entrantId maps from StartGG raw seeds.
	const pidToSeedId = new Map<number, number>();
	const pidToEntrantId = new Map<number, number>();
	for (const seedNode of sgSeeds) {
		const playerId = extractPlayerId(seedNode.entrant ?? {});
		const entrantId = Number((seedNode as { entrant?: { id?: unknown } }).entrant?.id);
		if (playerId !== null) {
			pidToSeedId.set(playerId, seedNode.id);
			if (entrantId && !isNaN(entrantId)) pidToEntrantId.set(playerId, entrantId);
		}
	}

	let seeds: { seedNum: number; gamerTag: string; playerId?: number }[];

	if (overrideSeeds?.length) {
		seeds = overrideSeeds;

		// Apply reordered seeding to StartGG so the bracket matches.
		const seedMapping: { seedId: number; seedNum: number }[] = [];
		for (const s of overrideSeeds) {
			if (s.playerId == null) continue;
			const seedId = pidToSeedId.get(s.playerId);
			if (seedId !== undefined) {
				seedMapping.push({ seedId, seedNum: s.seedNum });
			}
		}
		if (seedMapping.length) {
			seedMapping.sort((a, b) => a.seedNum - b.seedNum);
			await gql(UPDATE_PHASE_SEEDING_MUTATION, { phaseId, seedMapping });
		}
	} else {
		seeds = await fetchPhaseSeedsWithTags(phaseId);

		// If Swiss phase is empty, try reading seeds from other events.
		if (!seeds.length) {
			const tournSlug = resolvedSlug.match(/tournament\/([^/]+)/)?.[1];
			if (tournSlug) {
				const tData = await gql<{ tournament: { events: { id: number; name: string }[] } }>(
					TOURNAMENT_QUERY, { slug: tournSlug }
				);
				const otherEvents = (tData?.tournament?.events ?? []).filter((e) => e.id !== eventId);
				for (const evt of otherEvents) {
					const evtPhases = await gql<{ event: { phases: { id: number }[] } }>(
						EVENT_PHASES_QUERY, { eventId: evt.id }
					);
					const fallbackPhaseId = evtPhases?.event?.phases?.[0]?.id;
					if (!fallbackPhaseId) continue;
					const [fallbackSeeds, fallbackSgSeeds] = await Promise.all([
						fetchPhaseSeedsWithTags(fallbackPhaseId),
						fetchPhaseSeeds(fallbackPhaseId).catch(() => [])
					]);
					if (fallbackSeeds.length) {
						seeds = fallbackSeeds;
						sgSeeds = fallbackSgSeeds;
						// Rebuild maps from fallback seeds
						pidToSeedId.clear();
						pidToEntrantId.clear();
						for (const seedNode of sgSeeds) {
							const playerId = extractPlayerId(seedNode.entrant ?? {});
							const entrantId = Number((seedNode as { entrant?: { id?: unknown } }).entrant?.id);
							if (playerId !== null) {
								pidToSeedId.set(playerId, seedNode.id);
								if (entrantId && !isNaN(entrantId)) pidToEntrantId.set(playerId, entrantId);
							}
						}
						break;
					}
				}
			}
		}
	}

	if (!seeds.length) {
		return Response.json({ error: 'No seeds found in first phase' }, { status: 404 });
	}

	// What reseeding after subs will treat as already seated.
	const startggTournamentSlug = resolvedSlug.match(/tournament\/([^/]+)/)?.[1];
	if (startggTournamentSlug) {
		await saveSeatedRecord(
			startggTournamentSlug,
			[...seeds].sort((a, b) => a.seedNum - b.seedNum).map((s) => ({ playerId: s.playerId, gamerTag: s.gamerTag }))
		).catch(() => {});
	}

	const tourneySlug = resolvedSlug.replace(/\//g, '-');
	const entrants: Entrant[] = seeds.map((s, i) => ({
		id: `e-${i + 1}`,
		gamerTag: s.gamerTag,
		initialSeed: s.seedNum,
		startggEntrantId: s.playerId != null ? pidToEntrantId.get(s.playerId) : undefined
	}));

	if (mode === 'gauntlet') {
		const settings = { numRounds: 0, numStations, streamStation: streamStation ?? 16 };
		const players = entrants.map((e) => ({ entrantId: e.id, seed: e.initialSeed }));
		const fakeStandings: FinalStanding[] = entrants.map((e) => ({
			rank: e.initialSeed, entrantId: e.id, gamerTag: e.gamerTag,
			wins: 0, losses: 0, initialSeed: e.initialSeed, totalScore: 0,
			basePoints: 0, winPoints: 0, lossPoints: 0, cinderellaBonus: 0,
			expectedWins: 0, winsAboveExpected: 0, bracket: 'main' as const
		}));
		let mainBracket = generateBracket('main', players, fakeStandings);
		mainBracket = assignBracketStations(mainBracket, settings, 'main');

		const state: TournamentState = {
			slug: tourneySlug, name: eventName, mode: 'gauntlet',
			phase: 'brackets', entrants, settings,
			rounds: [], currentRound: 0,
			brackets: { main: mainBracket },
			startggEventId: eventId, startggEventSlug: resolvedSlug,
			createdAt: Date.now(), updatedAt: Date.now()
		};

		const stashedAttendance = await restoreAttendance(eventId, entrants.map((e) => e.gamerTag));
		if (stashedAttendance) state.attendance = stashedAttendance;

		await saveTournament(state);
		return Response.json(state);
	}

	const numRounds = isShortSwissMode(mode) ? 3 : (numRoundsOverride ?? calculateRecommendedRounds(seeds.length, numStations));
	if (numRounds === null) {
		return Response.json({ error: 'Too few stations for this number of players' }, { status: 400 });
	}
	if (numRounds > 5) {
		return Response.json({ error: 'Max 5 Swiss rounds supported' }, { status: 400 });
	}
	if (numRounds < 1) {
		return Response.json({ error: 'At least 1 Swiss round required' }, { status: 400 });
	}

	// Fetch phase groups for ALL Swiss rounds (each StartGG phase = one round).
	const swissPhases = phases.filter((p) => !p.name.toLowerCase().includes('final'))
		.sort((a, b) => {
			const numA = parseInt(a.name.match(/\d+/)?.[0] ?? '0');
			const numB = parseInt(b.name.match(/\d+/)?.[0] ?? '0');
			return numA - numB;
		});
	const finalStandingsPhase = phases.find((p) => p.name.toLowerCase().includes('final'));
	const allRoundGroups: { id: number; displayIdentifier: string; phaseId: number; roundNumber: number }[] = [];
	for (let i = 0; i < swissPhases.length; i++) {
		const phase = swissPhases[i];
		const roundNum = parseInt(phase.name.match(/\d+/)?.[0] ?? String(i + 1));
		const groups = await fetchPhaseGroups(phase.id).catch(() => []);
		if (groups.length > 0) {
			allRoundGroups.push({ ...groups[0], phaseId: phase.id, roundNumber: roundNum });
		}
	}
	let finalStandingsPhaseGroupId: number | undefined;
	if (finalStandingsPhase) {
		const groups = await fetchPhaseGroups(finalStandingsPhase.id).catch(() => []);
		if (groups.length > 0) finalStandingsPhaseGroupId = groups[0].id;
	}

	const state: TournamentState = {
		slug: tourneySlug,
		name: eventName,
		mode: mode !== 'default' ? mode : undefined,
		phase: 'swiss',
		entrants,
		settings: {
			numRounds,
			numStations,
			streamStation: streamStation ?? 16
		},
		rounds: [],
		currentRound: 0,
		startggEventId: eventId,
		startggEventSlug: resolvedSlug,
		startggPhase1Id: phaseId,
		startggPhase1Groups: allRoundGroups.length ? allRoundGroups : undefined,
		startggFinalStandingsPhaseId: finalStandingsPhase?.id,
		startggFinalStandingsPhaseGroupId: finalStandingsPhaseGroupId,
		createdAt: Date.now(),
		updatedAt: Date.now()
	};

	const stashedAttendance = await restoreAttendance(eventId, entrants.map((e) => e.gamerTag));
	if (stashedAttendance) state.attendance = stashedAttendance;

	await saveTournament(state);
	return Response.json(state);
};
