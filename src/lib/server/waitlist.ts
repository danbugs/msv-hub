/**
 * Creating the waitlist thread once an event is full.
 *
 * Kept apart from the endpoint that usually calls it so that every scheduled job can run
 * the same check: the waitlist must not depend on one schedule happening to be awake at
 * the moment the last spot goes.
 */
import { createForumPost, sendMessage, shortenSlug, truncateTo100 } from '$lib/server/discord';
import { saveDiscordConfig, acquireLock, holdLock, releaseLock, type DiscordConfig } from '$lib/server/store';

const WAITLIST_CHANNEL_ID = '1193295598166737118';
const ANNOUNCE_CHANNEL_ID = '1066863301885173800';
const TALK_TO_BALROG = '1317322917129879562';
const CLAIM_TTL_SECONDS = 14 * 24 * 3600;
const CLAIM_WHILE_CREATING_SECONDS = 120;
const waitlistClaimKey = (eventSlug: string) => `discord:waitlist-created:${eventSlug}`;

export type WaitlistOutcome =
	| { created: true; summary: string }
	| { created: false; summary: string };

/**
 * Create the waitlist thread if the event is at its cap and has none yet.
 * `how` is added to the note in #talk-to-balrog, e.g. "manually" or "by the daily check".
 */
export async function createWaitlistIfCapped(
	config: Pick<DiscordConfig, 'eventSlug' | 'attendeeCap' | 'waitlistCreated' | 'nearCapAlerted'>,
	numEntrants: number,
	how = ''
): Promise<WaitlistOutcome> {
	if (config.waitlistCreated) return { created: false, summary: 'waitlist: already created' };

	if (numEntrants < config.attendeeCap) {
		const threshold = Math.ceil(config.attendeeCap * 0.75);
		if (numEntrants >= threshold && !config.nearCapAlerted) {
			await sendMessage(
				TALK_TO_BALROG,
				`📊 Attendee check: **${numEntrants}/${config.attendeeCap}** for \`${config.eventSlug}\` — monitoring for cap`
			).catch(() => {});
			await saveDiscordConfig({ nearCapAlerted: true });
		}
		return { created: false, summary: `waitlist: ${numEntrants}/${config.attendeeCap}` };
	}

	// One thread per event, even if two scheduled calls arrive in the same second or the
	// flag cannot be saved afterwards. The claim is taken atomically before the thread is
	// created. It starts short, so a call that dies halfway does not block the waitlist for
	// good, and is kept for two weeks only once the thread exists.
	const claim = waitlistClaimKey(config.eventSlug);
	if (!(await acquireLock(claim, CLAIM_WHILE_CREATING_SECONDS))) {
		return { created: false, summary: 'waitlist: already created or being created by another call' };
	}
	try {
		await createWaitlistThread(config);
	} catch (e) {
		await releaseLock(claim).catch(() => {});
		throw e;
	}
	await holdLock(claim, CLAIM_TTL_SECONDS).catch(() => {});
	await saveDiscordConfig({ waitlistCreated: true, nearCapAlerted: true }).catch(() => {});

	const shortSlug = shortenSlug(config.eventSlug);
	await sendMessage(
		ANNOUNCE_CHANNEL_ID,
		`📢 **${shortSlug}** just capped! Add yourself to the waitlist: <#${WAITLIST_CHANNEL_ID}>`
	).catch(() => { /* best-effort */ });
	await sendMessage(
		TALK_TO_BALROG,
		`✅ Waitlist created${how ? ` ${how}` : ''} for **${shortSlug}** (${numEntrants}/${config.attendeeCap})`
	).catch(() => {});

	return { created: true, summary: 'waitlist thread created' };
}

/** Take the short claim before creating a thread by hand. False if another call holds it. */
export async function beginWaitlist(eventSlug: string): Promise<boolean> {
	return acquireLock(waitlistClaimKey(eventSlug), CLAIM_WHILE_CREATING_SECONDS);
}

/** Record that this event has its waitlist thread (for a thread created by hand). */
export async function claimWaitlist(eventSlug: string): Promise<void> {
	if (eventSlug) await holdLock(waitlistClaimKey(eventSlug), CLAIM_TTL_SECONDS);
}

/** Lets the dashboard's "Reset Flag" really allow a second thread for the same event. */
export async function forgetWaitlistClaim(eventSlug: string): Promise<void> {
	if (eventSlug) await releaseLock(waitlistClaimKey(eventSlug));
}

async function createWaitlistThread(config: Pick<DiscordConfig, 'eventSlug' | 'attendeeCap'>): Promise<void> {
	const waitlistNote =
		config.attendeeCap === 32
			? '\n\nTop 8 of this waitlist get priority registration for next week.'
			: '';
	const content =
		`Answer in the thread if you'd like to be added to the waitlist!${waitlistNote}\n\n` +
		`Please, let me know if you are bringing a setup. For example, "Dantotto setup"`;
	await createForumPost(WAITLIST_CHANNEL_ID, truncateTo100(`Waitlist for ${shortenSlug(config.eventSlug)}`), content);
}
