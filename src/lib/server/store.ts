import { Redis } from '@upstash/redis';
import { env } from '$env/dynamic/private';
import type { TournamentState, AttendeeStatus } from '$lib/types/tournament';
import { DEFAULT_MOTIVATIONAL_MESSAGES, DEFAULT_GIF_URLS } from '$lib/defaults';

export { DEFAULT_MOTIVATIONAL_MESSAGES, DEFAULT_GIF_URLS };

// ---------------------------------------------------------------------------
// Discord config
// ---------------------------------------------------------------------------

export interface DiscordConfig {
	/** start.gg event slug, e.g. "tournament/micro-132/event/ultimate-singles" */
	eventSlug: string;
	/** Max entrants before waitlist opens (32 or 64) */
	attendeeCap: 32 | 64;
	/** Scheduled announcement: day of week (mon-sun) */
	registrationDay: string;
	/** Scheduled announcement: hour in PST (0-23) */
	registrationHour: number;
	/** Scheduled announcement: minute (0-59) */
	registrationMinute: number;
	/** Custom announcement message template. Empty string = use hardcoded default. */
	announcementTemplate: string;
	/** When true, cron and attendee-check endpoints skip all Discord actions. */
	paused: boolean;
	/** Set to true once the waitlist thread has been created for the current event. */
	waitlistCreated: boolean;
	/** Set to true once a near-cap alert has been posted for the current event. */
	nearCapAlerted: boolean;
	/** Set to true once the fastest registrant has been posted for the current event. */
	fastestRegPosted: boolean;
	/**
	 * How many people were already registered (the TOs) when the hub opened registration
	 * for the current event. Everyone after that many in StartGG's export is a public
	 * registrant. Null until the hub opens registration itself.
	 */
	attendeesAtOpen?: number | null;
	/** Event slug `attendeesAtOpen` was counted for; the count is ignored for any other event. */
	attendeesAtOpenFor?: string;
	/**
	 * Event slug the registration announcement was last posted for. While it equals
	 * `eventSlug` the announcement is not posted again; a new event clears it by being new.
	 */
	announcedEventSlug?: string;
	/** Event slug the hub last opened registration for, tracked the same way. */
	registrationOpenedEventSlug?: string;
	updatedAt: number;
}

const DISCORD_CONFIG_KEY = 'discord:config';

const DEFAULT_DISCORD_CONFIG: DiscordConfig = {
	eventSlug: '',
	attendeeCap: 32,
	registrationDay: 'wed',
	registrationHour: 8,
	registrationMinute: 30,
	announcementTemplate: '',
	paused: false,
	waitlistCreated: false,
	nearCapAlerted: false,
	fastestRegPosted: false,
	updatedAt: 0
};

// ---------------------------------------------------------------------------
// Community config (motivational messages list)
// ---------------------------------------------------------------------------

export interface CommunityConfig {
	motivationalMessages: string[];
	gifUrls: string[];
	updatedAt: number;
}

const COMMUNITY_CONFIG_KEY = 'discord:community';

const DEFAULT_COMMUNITY_CONFIG: CommunityConfig = {
	motivationalMessages: DEFAULT_MOTIVATIONAL_MESSAGES,
	gifUrls: DEFAULT_GIF_URLS,
	updatedAt: 0
};

export async function getCommunityConfig(): Promise<CommunityConfig> {
	const redis = getRedis();
	const data = await redis.get<string>(COMMUNITY_CONFIG_KEY);
	if (!data) return { ...DEFAULT_COMMUNITY_CONFIG };
	const parsed = typeof data === 'string' ? JSON.parse(data) : data;
	return { ...DEFAULT_COMMUNITY_CONFIG, ...parsed };
}

export async function saveCommunityConfig(config: Partial<CommunityConfig>): Promise<CommunityConfig> {
	const redis = getRedis();
	const current = await getCommunityConfig();
	const next: CommunityConfig = { ...current, ...config, updatedAt: Date.now() };
	await redis.set(COMMUNITY_CONFIG_KEY, JSON.stringify(next));
	return next;
}

// ---------------------------------------------------------------------------
// Fastest registrant leaderboard
// ---------------------------------------------------------------------------

export interface FastestRegEntry {
	/** e.g. "MSV#135" or "Macro#7" */
	eventLabel: string;
	/** Winner's gamer tag */
	winnerTag: string;
	/** Winner's Discord ID (for <@id> mentions) */
	winnerDiscordId: string;
	/** Top 3 runners-up: { tag, discordId } */
	runnersUp: { tag: string; discordId: string }[];
}

export interface FastestRegLeaderboard {
	/** Per-event winners in chronological order */
	entries: FastestRegEntry[];
	/** Discord thread ID for the leaderboard post */
	threadId: string;
	/** Discord message ID of the leaderboard body (first message, for editing) */
	leaderboardMessageId: string;
	/** Current season number (used in thread title) */
	seasonNumber?: number;
	updatedAt: number;
}

/**
 * Parse existing leaderboard text (from a human-maintained Discord message)
 * into FastestRegEntry[]. Looks for lines like "MSV#125) @Dom" or "MSV#125) <@123>"
 */
export function parseLeaderboardEntries(text: string): FastestRegEntry[] {
	const entries: FastestRegEntry[] = [];
	// Match lines like: MSV#125) @Dom  or  Macro#7) <@123>  or  MaSV#125) Dom
	const lineRegex = /((?:MSV|MaSV|Macro)#\d+)\)\s*(.+)/gi;
	let match;
	while ((match = lineRegex.exec(text)) !== null) {
		const eventLabel = match[1];
		let winnerRaw = match[2].trim();
		let winnerTag = winnerRaw;
		let winnerDiscordId = '';

		// Extract Discord mention: <@123456789>
		const mentionMatch = winnerRaw.match(/^<@(\d{17,20})>/);
		if (mentionMatch) {
			winnerDiscordId = mentionMatch[1];
			winnerTag = winnerRaw.replace(/<@\d+>/, '').trim() || `User${mentionMatch[1].slice(-4)}`;
		}
		// Strip leading @ from plain text
		if (winnerTag.startsWith('@')) winnerTag = winnerTag.slice(1);

		entries.push({ eventLabel, winnerTag, winnerDiscordId, runnersUp: [] });
	}
	return entries;
}

const FASTEST_REG_KEY = 'discord:fastest_reg_leaderboard';

export async function getFastestRegLeaderboard(): Promise<FastestRegLeaderboard | null> {
	const redis = getRedis();
	const data = await redis.get<string>(FASTEST_REG_KEY);
	if (!data) return null;
	return typeof data === 'string' ? JSON.parse(data) : data as unknown as FastestRegLeaderboard;
}

export async function saveFastestRegLeaderboard(lb: FastestRegLeaderboard): Promise<void> {
	const redis = getRedis();
	lb.updatedAt = Date.now();
	await redis.set(FASTEST_REG_KEY, JSON.stringify(lb));
}

/**
 * Build the leaderboard text from entries.
 * Format matches the Discord forum post style.
 */
export function buildLeaderboardText(entries: FastestRegEntry[]): string {
	if (entries.length === 0) return 'No fastest registrant data yet.';

	// Count points per player (by discordId, fallback to tag)
	// Macro events are worth 2 points, regular MSV events are worth 1
	const wins = new Map<string, { tag: string; discordId: string; count: number }>();
	for (const e of entries) {
		const pts = e.eventLabel.startsWith('Macro#') ? 2 : 1;
		const key = e.winnerDiscordId || e.winnerTag.toLowerCase();
		const existing = wins.get(key);
		if (existing) {
			existing.count += pts;
		} else {
			wins.set(key, { tag: e.winnerTag, discordId: e.winnerDiscordId, count: pts });
		}
	}

	// Sort by win count descending
	const sorted = [...wins.values()].sort((a, b) => b.count - a.count);

	// Group by rank
	const lines: string[] = [];
	const medals = ['🥇', '🥈', '🥉'];
	let prevCount = -1;
	let rank = 0;
	for (const player of sorted) {
		if (player.count !== prevCount) {
			rank++;
			prevCount = player.count;
		}
		if (rank > 3) break;
		const medal = medals[rank - 1] ?? '';
		const mention = player.discordId && /^\d{17,20}$/.test(player.discordId) ? `<@${player.discordId}>` : player.tag;
		const winLabel = player.count === 1 ? '1 pt' : `${player.count} pts`;

		// Find others at same rank
		const sameRank = sorted.filter((p) => p.count === player.count);
		if (sameRank.length > 1 && sameRank[0] === player) {
			// Print all at this rank on one line
			const mentions = sameRank.map((p) => p.discordId ? `<@${p.discordId}>` : p.tag).join(' / ');
			lines.push(`${medal} ${mentions} (${winLabel})`);
			// Skip the rest at this rank
			continue;
		} else if (sameRank.length > 1) {
			continue; // Already printed
		}
		lines.push(`${medal} ${mention} (${winLabel})`);
	}

	lines.push('');

	// Per-event history
	for (const e of entries) {
		const mention = e.winnerDiscordId && /^\d{17,20}$/.test(e.winnerDiscordId) ? `<@${e.winnerDiscordId}>` : e.winnerTag;
		lines.push(`${e.eventLabel}) ${mention}`);
	}

	return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Last motivational timestamp
// ---------------------------------------------------------------------------

const LAST_MOTIVATIONAL_KEY = 'discord:last_motivational';

export async function getLastMotivationalTs(): Promise<number> {
	const redis = getRedis();
	const val = await redis.get<string>(LAST_MOTIVATIONAL_KEY);
	if (!val) return 0;
	return parseInt(typeof val === 'string' ? val : String(val), 10);
}

export async function setLastMotivationalTs(ts: number): Promise<void> {
	const redis = getRedis();
	await redis.set(LAST_MOTIVATIONAL_KEY, String(ts));
}

export async function getDiscordConfig(): Promise<DiscordConfig> {
	const redis = getRedis();
	const data = await redis.get<string>(DISCORD_CONFIG_KEY);
	if (!data) return { ...DEFAULT_DISCORD_CONFIG };
	const parsed = typeof data === 'string' ? JSON.parse(data) : data;
	return { ...DEFAULT_DISCORD_CONFIG, ...parsed };
}

export async function saveDiscordConfig(config: Partial<DiscordConfig>): Promise<DiscordConfig> {
	const redis = getRedis();
	const current = await getDiscordConfig();
	const next: DiscordConfig = { ...current, ...config, updatedAt: Date.now() };
	await redis.set(DISCORD_CONFIG_KEY, JSON.stringify(next));
	return next;
}

function getRedis(): Redis {
	const url = env.UPSTASH_REDIS_REST_URL;
	const token = env.UPSTASH_REDIS_REST_TOKEN;
	if (!url || !token) throw new Error('UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set');
	return new Redis({ url, token });
}

const KEY_PREFIX = 'tournament:';
const ACTIVE_KEY = 'tournament:active';

export async function saveTournament(state: TournamentState): Promise<void> {
	const redis = getRedis();
	state.updatedAt = Date.now();
	await redis.set(`${KEY_PREFIX}${state.slug}`, JSON.stringify(state));
	await redis.set(ACTIVE_KEY, state.slug);
}

export async function getTournament(slug: string): Promise<TournamentState | null> {
	const redis = getRedis();
	const data = await redis.get<string>(`${KEY_PREFIX}${slug}`);
	if (!data) return null;
	return typeof data === 'string' ? JSON.parse(data) : data as unknown as TournamentState;
}

export async function getActiveTournament(): Promise<TournamentState | null> {
	const redis = getRedis();
	const slug = await redis.get<string>(ACTIVE_KEY);
	if (!slug) return null;
	return getTournament(slug);
}

// ---------------------------------------------------------------------------
// Snapshots — a copy of the tournament taken before risky actions (round start,
// result fixes, StartGG syncs/resets, delete) so a TO can roll back MSV Hub state.
// ---------------------------------------------------------------------------

const SNAPSHOT_PREFIX = 'tournament:snaps:';
const SNAPSHOT_KEEP = 15;
const SNAPSHOT_TTL = 60 * 60 * 24 * 7;

export interface SnapshotMeta {
	ts: number;
	reason: string;
	by?: string;
	phase: TournamentState['phase'];
	currentRound: number;
}

/**
 * Best-effort: a snapshot failure must never block the action it protects.
 * Serializes before the first await so later mutations of `state` can't leak in.
 */
export async function snapshotTournament(state: TournamentState, reason: string, by?: string): Promise<void> {
	const entry = JSON.stringify({
		meta: { ts: Date.now(), reason, by, phase: state.phase, currentRound: state.currentRound } satisfies SnapshotMeta,
		state
	});
	try {
		const redis = getRedis();
		const key = `${SNAPSHOT_PREFIX}${state.slug}`;
		await redis.lpush(key, entry);
		await redis.ltrim(key, 0, SNAPSHOT_KEEP - 1);
		await redis.expire(key, SNAPSHOT_TTL);
	} catch (e) {
		console.error('[snapshot] failed:', e);
	}
}

type SnapshotEntry = { meta: SnapshotMeta; state: TournamentState };

async function readSnapshots(slug: string): Promise<SnapshotEntry[]> {
	const redis = getRedis();
	const raw = await redis.lrange<SnapshotEntry | string>(`${SNAPSHOT_PREFIX}${slug}`, 0, -1);
	return raw.map((r) => (typeof r === 'string' ? JSON.parse(r) : r));
}

export async function listSnapshots(slug: string): Promise<SnapshotMeta[]> {
	return (await readSnapshots(slug)).map((s) => s.meta);
}

/** Only the newest snapshot's details: cheap enough to ask after every result. */
export async function latestSnapshotMeta(slug: string): Promise<SnapshotMeta | null> {
	const raw = await getRedis().lrange<SnapshotEntry | string>(`${SNAPSHOT_PREFIX}${slug}`, 0, 0);
	const first = raw[0];
	if (!first) return null;
	return (typeof first === 'string' ? JSON.parse(first) : first).meta;
}

export async function getSnapshot(slug: string, ts: number): Promise<TournamentState | null> {
	return (await readSnapshots(slug)).find((s) => s.meta.ts === ts)?.state ?? null;
}

/**
 * Strips TO-only fields before state is sent to public pages: attendance holds
 * Discord IDs and registration times, and startggSync holds internal error logs.
 */
export function toPublicTournament(state: TournamentState | null): TournamentState | null {
	if (!state) return null;
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	const { attendance, startggSync, ...rest } = state;
	return rest;
}

/**
 * The active tournament if it's actually running: not completed and touched in
 * the last 12h, so last week's abandoned state doesn't read as "live".
 */
export async function getLiveTournamentSummary(): Promise<{ slug: string; name: string; phase: TournamentState['phase'] } | null> {
	const t = await getActiveTournament();
	if (!t || t.phase === 'completed' || Date.now() - t.updatedAt > 12 * 60 * 60 * 1000) return null;
	return { slug: t.slug, name: t.name, phase: t.phase };
}

export async function deleteTournament(slug: string): Promise<void> {
	const redis = getRedis();
	const data = await redis.get<string>(`${KEY_PREFIX}${slug}`);
	if (data) {
		const tournament: TournamentState = typeof data === 'string' ? JSON.parse(data) : data as unknown as TournamentState;
		if (tournament.startggEventId && tournament.attendance?.length) {
			await stashAttendance(tournament.startggEventId, await getAttendance(tournament));
		}
	}
	await redis.del(`${KEY_PREFIX}${slug}`);
	const active = await redis.get<string>(ACTIVE_KEY);
	if (active === slug) await redis.del(ACTIVE_KEY);
	// Lets the dashboard offer a restore after an accidental delete.
	await redis.set(LAST_DELETED_KEY, slug, { ex: SNAPSHOT_TTL });
}

const LAST_DELETED_KEY = 'tournament:last-deleted';

export async function getLastDeletedSlug(): Promise<string | null> {
	return getRedis().get<string>(LAST_DELETED_KEY);
}

// ---------------------------------------------------------------------------
// Attendance flags — kept in their own hash, one field per player, instead of
// inside the tournament blob. Swiss/bracket reports read-modify-write the whole
// tournament across slow StartGG calls, which silently reverted any toggle a TO
// made in the meantime.
// ---------------------------------------------------------------------------

export type AttendanceFlags = Pick<AttendeeStatus, 'present' | 'late' | 'setupDeployed'>;

const ATTENDANCE_FLAGS_PREFIX = 'attendance:flags:';
const ATTENDANCE_FLAGS_TTL = 60 * 60 * 24 * 30;

export async function getAttendanceFlags(slug: string): Promise<Map<string, AttendanceFlags>> {
	const redis = getRedis();
	const raw = await redis.hgetall<Record<string, AttendanceFlags | string>>(`${ATTENDANCE_FLAGS_PREFIX}${slug}`);
	const out = new Map<string, AttendanceFlags>();
	for (const [tag, v] of Object.entries(raw ?? {})) {
		out.set(tag, typeof v === 'string' ? JSON.parse(v) : v);
	}
	return out;
}

/** Merges `patch` into one player's flags and returns the result. */
export async function setAttendanceFlags(slug: string, gamerTag: string, base: AttendanceFlags, patch: AttendanceFlags): Promise<AttendanceFlags> {
	const redis = getRedis();
	const key = `${ATTENDANCE_FLAGS_PREFIX}${slug}`;
	const field = gamerTag.toLowerCase();
	const stored = await redis.hget<AttendanceFlags | string>(key, field);
	const current = stored ? (typeof stored === 'string' ? JSON.parse(stored) : stored) : base;
	const next: AttendanceFlags = { ...current, ...patch };
	await redis.hset(key, { [field]: JSON.stringify(next) });
	await redis.expire(key, ATTENDANCE_FLAGS_TTL);
	return next;
}

/** Overlays the per-player flag hash onto the roster stored in the tournament. */
export async function getAttendance(state: TournamentState): Promise<AttendeeStatus[]> {
	const list = state.attendance ?? [];
	if (!list.length) return list;
	const flags = await getAttendanceFlags(state.slug);
	return list.map((a) => {
		const f = flags.get(a.gamerTag.toLowerCase());
		return f ? { ...a, ...f } : a;
	});
}

const ATTENDANCE_STASH_PREFIX = 'attendance:stash:';
const ATTENDANCE_STASH_TTL = 60 * 60 * 24; // 24 hours

async function stashAttendance(eventId: number, attendance: AttendeeStatus[]): Promise<void> {
	const redis = getRedis();
	await redis.set(`${ATTENDANCE_STASH_PREFIX}${eventId}`, JSON.stringify(attendance), { ex: ATTENDANCE_STASH_TTL });
}

export async function restoreAttendance(eventId: number, entrantTags: string[]): Promise<AttendeeStatus[] | null> {
	const redis = getRedis();
	const data = await redis.get<string>(`${ATTENDANCE_STASH_PREFIX}${eventId}`);
	if (!data) return null;
	await redis.del(`${ATTENDANCE_STASH_PREFIX}${eventId}`);
	const stashed: AttendeeStatus[] = typeof data === 'string' ? JSON.parse(data) : data as unknown as AttendeeStatus[];
	const stashedByTag = new Map(stashed.map((a) => [a.gamerTag.toLowerCase(), a]));
	return entrantTags.map((tag) => {
		const existing = stashedByTag.get(tag.toLowerCase());
		if (existing) return existing;
		return { gamerTag: tag, pledgedSetup: false };
	});
}

// ---------------------------------------------------------------------------
// The last seating applied to a StartGG tournament, in seed order. Reseeding after subs
// reads it to tell who was already seated from who joined since. StartGG's own seed
// order is no record of it: the initial sync rearranges round 1 seeds on StartGG.
// ---------------------------------------------------------------------------

const SEATED_PREFIX = 'seeding:seated:';
const SEATED_TTL = 60 * 60 * 24 * 14;

export async function saveSeatedRecord(
	tournamentSlug: string,
	players: { playerId?: number; gamerTag: string }[]
): Promise<void> {
	await getRedis().set(`${SEATED_PREFIX}${tournamentSlug}`, JSON.stringify(players), { ex: SEATED_TTL });
}

export async function getSeatedRecord(tournamentSlug: string): Promise<{ playerId?: number; gamerTag: string }[] | null> {
	const data = await getRedis().get<string | { playerId?: number; gamerTag: string }[]>(`${SEATED_PREFIX}${tournamentSlug}`);
	if (!data) return null;
	return typeof data === 'string' ? JSON.parse(data) : data;
}

// ---------------------------------------------------------------------------
// Event creation config (automated Tuesday cron)
// ---------------------------------------------------------------------------

export interface TOConfig {
	name: string;
	discriminator: string;
	playerId?: number;
	prefix: string;
	/** When true, this TO is auto-registered on event creation */
	autoRegister: boolean;
}

/** Where an event is held, as StartGG wants it. */
export interface EventVenue {
	name: string;
	fullAddress: string;
	city: string;
	state: string;
	postalCode: string;
	countryCode: string;
	lat: number;
	lng: number;
	/** Google place ID. Optional: StartGG maps the venue from lat/lng without it. */
	placeId?: string;
}

export interface EventConfig {
	nextEventNumber: number;
	srcTournamentId: number;
	hubIds: string[];
	discordLink: string;
	shortSlug: string;
	tos: TOConfig[];
	lastCreatedTournamentId?: number;
	lastCreatedTournamentSlug?: string;
	/** When true, the Tuesday cron skips event creation. */
	paused: boolean;
	/** Venue set on every created event. */
	venue: EventVenue;
	/** Markdown for the event page's description. Empty leaves whatever the clone carried over. */
	details: string;
	/** Markdown for the event page's "getting there" section. Empty leaves the clone's. */
	gettingThere: string;
	updatedAt: number;
}

const EVENT_CONFIG_KEY = 'event:config';

export const DEFAULT_EVENT_VENUE: EventVenue = {
	name: 'Fable Diner & Bar',
	fullAddress: '755 Richards St, Vancouver, BC V6B 3A6, Canada',
	city: 'Vancouver',
	state: 'BC',
	postalCode: 'V6B 3A6',
	countryCode: 'CA',
	lat: 49.2807525,
	lng: -123.1171855
};

const DEFAULT_EVENT_CONFIG: EventConfig = {
	nextEventNumber: 139,
	srcTournamentId: 904941,
	hubIds: ['329'],
	discordLink: 'https://discord.gg/jRQ7zC8aVw',
	shortSlug: 'microspacing-van',
	tos: [
		{ name: 'Dantotto', discriminator: '566b1fb5', prefix: 'MSFT', autoRegister: true },
		{ name: 'Momonokill', discriminator: 'e512184a', prefix: '', autoRegister: true },
		{ name: 'Ticolol', discriminator: 'a5213bd8', prefix: '', autoRegister: true },
		{ name: 'Bochito', discriminator: 'ccda65ba', prefix: '', autoRegister: true },
		{ name: 'Little Cheese', discriminator: 'acdd13db', prefix: '', autoRegister: false }
	],
	paused: false,
	venue: { ...DEFAULT_EVENT_VENUE },
	details: '',
	gettingThere: '',
	updatedAt: 0
};

export async function getEventConfig(): Promise<EventConfig> {
	const redis = getRedis();
	const data = await redis.get<string>(EVENT_CONFIG_KEY);
	if (!data) return { ...DEFAULT_EVENT_CONFIG, tos: [...DEFAULT_EVENT_CONFIG.tos] };
	const parsed = typeof data === 'string' ? JSON.parse(data) : data;
	return { ...DEFAULT_EVENT_CONFIG, ...parsed };
}

export async function saveEventConfig(config: Partial<EventConfig>): Promise<EventConfig> {
	const redis = getRedis();
	const current = await getEventConfig();
	const next: EventConfig = { ...current, ...config, updatedAt: Date.now() };
	await redis.set(EVENT_CONFIG_KEY, JSON.stringify(next));
	return next;
}

// ---------------------------------------------------------------------------
// Login OTPs — kept in Redis so send-otp and verify-otp can land on different
// serverless instances.
// ---------------------------------------------------------------------------

const OTP_PREFIX = 'auth:otp:';
const OTP_ATTEMPTS_PREFIX = 'auth:otp-attempts:';

export async function setOTP(email: string, code: string, ttlSec: number): Promise<void> {
	const redis = getRedis();
	// A fresh code resets the attempt budget.
	await Promise.all([
		redis.set(`${OTP_PREFIX}${email}`, code, { ex: ttlSec }),
		redis.del(`${OTP_ATTEMPTS_PREFIX}${email}`)
	]);
}

export async function getOTP(email: string): Promise<string | null> {
	const redis = getRedis();
	const code = await redis.get<string | number>(`${OTP_PREFIX}${email}`);
	// Upstash auto-deserializes numeric strings, so normalize back to string.
	return code == null ? null : String(code);
}

/** Increments the failed-attempt counter and returns the new count. */
export async function incrOTPAttempts(email: string, ttlSec: number): Promise<number> {
	const redis = getRedis();
	const key = `${OTP_ATTEMPTS_PREFIX}${email}`;
	const n = await redis.incr(key);
	if (n === 1) await redis.expire(key, ttlSec);
	return n;
}

export async function deleteOTP(email: string): Promise<void> {
	const redis = getRedis();
	await redis.del(`${OTP_PREFIX}${email}`, `${OTP_ATTEMPTS_PREFIX}${email}`);
}

// ---------------------------------------------------------------------------
// Distributed lock (SET NX with TTL) — serializes concurrent reports during
// the preview→real conversion window.
// ---------------------------------------------------------------------------

/** Acquire a lock atomically. Returns true if acquired. TTL in seconds. */
export async function acquireLock(key: string, ttlSec = 15): Promise<boolean> {
	const redis = getRedis();
	// Upstash SET with NX + EX options
	const res = await redis.set(key, '1', { nx: true, ex: ttlSec });
	return res === 'OK';
}

/** Wait for a lock to be released (polling). Returns true if released in time. */
export async function waitForLock(key: string, timeoutMs = 8000, pollMs = 200): Promise<boolean> {
	const redis = getRedis();
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const exists = await redis.exists(key);
		if (!exists) return true;
		await new Promise<void>((r) => setTimeout(r, pollMs));
	}
	return false;
}

export async function releaseLock(key: string): Promise<void> {
	const redis = getRedis();
	await redis.del(key);
}

/** Keep a lock this caller holds for longer (or take it outright), whatever its current TTL. */
export async function holdLock(key: string, ttlSec: number): Promise<void> {
	await getRedis().set(key, '1', { ex: ttlSec });
}

/** Held while a StartGG sync runs; that sync saves the whole tournament when it ends. */
export const STARTGG_SYNC_LOCK = 'lock:startgg-sync';

export async function isLocked(key: string): Promise<boolean> {
	return (await getRedis().exists(key)) === 1;
}

// A StartGG sync is one long request. Its latest step is kept here so any open
// dashboard can show that it is moving, not just the one that started it.
const SYNC_PROGRESS_KEY = 'startgg-sync:progress';

export interface SyncProgress { step: string; startedAt: number; at: number }

export async function setSyncProgress(progress: SyncProgress | null): Promise<void> {
	const redis = getRedis();
	if (!progress) await redis.del(SYNC_PROGRESS_KEY);
	else await redis.set(SYNC_PROGRESS_KEY, JSON.stringify(progress), { ex: 600 });
}

export async function getSyncProgress(): Promise<SyncProgress | null> {
	const raw = await getRedis().get<SyncProgress | string>(SYNC_PROGRESS_KEY);
	if (!raw) return null;
	return typeof raw === 'string' ? (JSON.parse(raw) as SyncProgress) : raw;
}

// Every call the registration cron receives, newest first. Without this there is no way
// to tell "the scheduler never called" from "it called and the hub decided not to post".
const DISCORD_CRON_LOG_KEY = 'discord:cron:log';
const ATTENDEE_CHECK_LOG_KEY = 'discord:attendee-check:log';

export interface DiscordCronRun { at: number; fired: boolean; reason: string }

export async function recordDiscordCronRun(run: DiscordCronRun): Promise<void> {
	const redis = getRedis();
	await redis.lpush(DISCORD_CRON_LOG_KEY, JSON.stringify(run));
	await redis.ltrim(DISCORD_CRON_LOG_KEY, 0, 29);
}

export async function getDiscordCronRuns(): Promise<DiscordCronRun[]> {
	const raw = await getRedis().lrange<DiscordCronRun | string>(DISCORD_CRON_LOG_KEY, 0, 29);
	return raw.map((r) => (typeof r === 'string' ? (JSON.parse(r) as DiscordCronRun) : r));
}

export interface AttendeeCheckRun { at: number; fired: boolean; entrants: number | null; reason: string }

/** Same idea for the waitlist check, which is called every few minutes: keep the last few hours. */
export async function recordAttendeeCheckRun(run: AttendeeCheckRun): Promise<void> {
	const redis = getRedis();
	await redis.lpush(ATTENDEE_CHECK_LOG_KEY, JSON.stringify(run));
	await redis.ltrim(ATTENDEE_CHECK_LOG_KEY, 0, 99);
}

export async function getAttendeeCheckRuns(): Promise<AttendeeCheckRun[]> {
	const raw = await getRedis().lrange<AttendeeCheckRun | string>(ATTENDEE_CHECK_LOG_KEY, 0, 99);
	return raw.map((r) => (typeof r === 'string' ? (JSON.parse(r) as AttendeeCheckRun) : r));
}

/**
 * Once-only markers kept together in one Redis set, so a caller can read every marker
 * for a tournament in one go and then claim only the new ones.
 */
export async function getClaimed(setKey: string): Promise<Set<string>> {
	return new Set((await getRedis().smembers(setKey)) as string[]);
}

/** Atomically claim `member`; true only for the first caller. */
export async function claimOnce(setKey: string, member: string, ttlSec: number): Promise<boolean> {
	const redis = getRedis();
	const added = await redis.sadd(setKey, member);
	await redis.expire(setKey, ttlSec);
	return added === 1;
}

export async function unclaim(setKey: string, member: string): Promise<void> {
	await getRedis().srem(setKey, member);
}
