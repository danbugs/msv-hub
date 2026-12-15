export interface StartggSyncState {
	/** True once the user confirms the main/redemption split is reflected in StartGG */
	splitConfirmed: boolean;
	/** Bracket match IDs (bracketName:matchId) awaiting report once split is confirmed */
	pendingBracketMatchIds: string[];
	/** True once the main bracket's players, sides and seeding are on StartGG. */
	mainBracketPushed?: boolean;
	/**
	 * True while the redemption bracket is still being filled or hasn't been pushed to
	 * StartGG yet: redemption results wait in the queue, main results are not held up.
	 */
	redemptionHeld?: boolean;
	/** Recent StartGG errors — shown in UI, cleared on next successful report */
	errors: { matchId: string; message: string; ts: number }[];
	/**
	 * True once the round's set IDs have been pre-cached from StartGG (real IDs, not preview).
	 * False while triggerConversionAndCache is running. Undefined = no sync attempted yet.
	 */
	cacheReady?: boolean;
	/**
	 * Set when a misreport fix regenerated pairings for a round whose pool is already started
	 * on StartGG. The user must reset the phase on StartGG, then click "Phase Reset Done"
	 * to re-seed and re-convert.
	 */
	pendingPhaseReset?: { roundNumber: number; phaseGroupId: number; phaseId: number };
}

/**
 * - default: Swiss, then top half to main and bottom half to redemption
 * - gauntlet: no Swiss, everyone in main, early exits feed redemption
 * - experimental1: 3 Swiss rounds, everyone starts main in winners, early exits feed redemption
 * - experimental2: 3 Swiss rounds, top half starts main in winners and bottom half in losers,
 *   early exits feed redemption
 */
export type TournamentMode = 'default' | 'gauntlet' | 'experimental1' | 'experimental2';

/** Core tournament state persisted in Redis */
export interface TournamentState {
	slug: string;
	name: string;
	phase: 'swiss' | 'brackets' | 'completed';
	mode?: TournamentMode;
	entrants: Entrant[];
	settings: TournamentSettings;
	rounds: SwissRound[];
	currentRound: number;
	finalStandings?: FinalStanding[];
	brackets?: { main: BracketState; redemption?: BracketState };
	createdAt: number;
	updatedAt: number;
	/** StartGG event ID — set when tournament is loaded from a StartGG event */
	startggEventId?: number;
	/** Original StartGG event slug (e.g. tournament/foo/event/bar) — used to pre-fill seeder */
	startggEventSlug?: string;
	/** StartGG phase ID for the Swiss phase — needed for updatePhaseSeeding */
	startggPhase1Id?: number;
	/** Phase groups for the Swiss rounds — one entry per round, indexed by round-1.
	 *  Each round may belong to a different StartGG phase (separate phases per round). */
	startggPhase1Groups?: { id: number; displayIdentifier: string; phaseId?: number; roundNumber?: number }[];
	/** StartGG phase ID for the "Final Standings" phase — used to push Swiss standings after bracket split */
	startggFinalStandingsPhaseId?: number;
	/** StartGG phase group ID inside the Final Standings phase */
	startggFinalStandingsPhaseGroupId?: number;
	/** StartGG event ID for the main bracket (separate event on StartGG) */
	startggMainBracketEventId?: number;
	/** StartGG event ID for the redemption bracket (separate event on StartGG) */
	startggRedemptionBracketEventId?: number;
	/** StartGG sync state for bracket reporting */
	startggSync?: StartggSyncState;
	/** Attendance and setup tracking — persisted for TO collaboration */
	attendance?: AttendeeStatus[];
	/** Phase transition timestamps for timing reports */
	phaseTimestamps?: {
		swissStartedAt?: number;
		swissCompletedAt?: number;
		bracketsStartedAt?: number;
		bracketsCompletedAt?: number;
	};
}

export interface AttendeeStatus {
	gamerTag: string;
	/** Pledged a setup during registration */
	pledgedSetup: boolean;
	/** TO confirmed player is present at venue */
	present?: boolean;
	/** TO confirmed player has set up their station */
	setupDeployed?: boolean;
	/** Player arriving late — accounted for but not at venue yet */
	late?: boolean;
	/** Registration timestamp from StartGG */
	registeredAt?: string;
	/** Discord user ID for pinging */
	discordId?: string;
}

export interface Entrant {
	id: string;
	gamerTag: string;
	initialSeed: number;
	/** StartGG entrant ID — populated when tournament is loaded from a StartGG event */
	startggEntrantId?: number;
}

export interface TournamentSettings {
	numRounds: number;
	numStations: number;
	streamStation: number; // which station number is stream (usually 1)
}

export interface SwissMatch {
	id: string;
	topPlayerId: string;
	bottomPlayerId: string;
	winnerId?: string;
	topScore?: number;
	bottomScore?: number;
	/** True if the loser won by DQ (opponent absent) */
	isDQ?: boolean;
	station?: number;
	isStream?: boolean;
	/** StartGG set ID — cached after first successful match lookup */
	startggSetId?: string;
	/** Timestamp (ms) when result was reported */
	reportedAt?: number;
}

export interface SwissRound {
	number: number;
	status: 'pending' | 'active' | 'completed';
	matches: SwissMatch[];
	byePlayerId?: string;
	/** Timestamp (ms) when this round was started */
	startedAt?: number;
	/** Timestamp (ms) when all matches in this round were reported */
	completedAt?: number;
}

export interface FinalStanding {
	rank: number;
	entrantId: string;
	gamerTag: string;
	wins: number;
	losses: number;
	initialSeed: number;
	totalScore: number;
	basePoints: number;
	winPoints: number;
	lossPoints: number;
	cinderellaBonus: number;
	expectedWins: number;
	winsAboveExpected: number;
	bracket: 'main' | 'redemption';
}

export interface BracketMatch {
	id: string;
	round: number; // positive = winners, negative = losers
	matchIndex: number;
	topPlayerId?: string;
	bottomPlayerId?: string;
	/**
	 * Seat held for a player who hasn't arrived yet: the redemption seed that will sit
	 * here once the main-bracket set that sends them over is decided. A held seat is
	 * not a bye.
	 */
	topPendingSeed?: number;
	bottomPendingSeed?: number;
	winnerId?: string;
	loserId?: string;
	topScore?: number;
	bottomScore?: number;
	/** True if the loser won by DQ (opponent absent) */
	isDQ?: boolean;
	topCharacters?: string[];
	bottomCharacters?: string[];
	/** Per-game winner: 'top' or 'bottom' for each game (used for accurate StartGG reporting) */
	gameWinners?: ('top' | 'bottom')[];
	/** Where winner advances to */
	winnerNextMatchId?: string;
	winnerNextSlot?: 'top' | 'bottom';
	/** Where loser drops to (DE only) */
	loserNextMatchId?: string;
	loserNextSlot?: 'top' | 'bottom';
	station?: number;
	isStream?: boolean;
	/** Timestamp (ms) when TO called this match to the station */
	calledAt?: number;
	/** Timestamp (ms) when result was reported */
	reportedAt?: number;
	/** StartGG set ID — cached after first successful match lookup */
	startggSetId?: string;
}

export interface BracketState {
	name: string;
	type: 'double_elimination';
	players: { entrantId: string; seed: number }[];
	matches: BracketMatch[];
	currentRound: number;
	/**
	 * Split start: seeds 1..winnersCount start in winners, the rest start in losers.
	 * Absent means everyone starts in winners.
	 */
	winnersCount?: number;
	/**
	 * Losers round (negative) after which the redemption bracket is built: everyone
	 * knocked out up to and including this round with at most one win goes to redemption.
	 * Only set on a split-start main bracket.
	 */
	redemptionCutoffRound?: number;
	/**
	 * Redemption of a split-start night: one entry per seed, naming the main-bracket set
	 * whose loser takes it. `entrantId` is filled in when that set is decided. The bracket
	 * exists from the moment main does and players are seated as they go out.
	 */
	arrivals?: { seed: number; fromMatchId: string; entrantId?: string }[];
	/**
	 * Winners-side opening sets of such a redemption, filled as players arrive rather than
	 * by a plan: who loses main's later losers sets can't be known ahead, so each arrival
	 * joins a waiting player with the same record tonight. With the Swiss wins and Swiss
	 * opponents (as "a|b" pairs) that decide it.
	 */
	seatOnArrival?: {
		matchIds: string[]; wins: Record<string, number>; met: string[];
		/** Undo only: main set → who already sat there, so a replay keeps the seats chosen live. */
		pinned?: Record<string, string>;
	};
}

/** Standings used during Swiss pairing */
export interface PlayerStanding {
	gamerTag: string;
	entrantId: string;
	seed: number;
	wins: number;
	losses: number;
	opponents: string[]; // entrant IDs
	opponentWins: number;
	byes: number;
}

/** Stream recommendation */
export interface StreamRecommendation {
	matchId: string;
	topPlayer: string;
	bottomPlayer: string;
	hypeScore: number;
	reasons: string[];
}
