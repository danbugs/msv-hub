/**
 * Opening registration and posting the announcement, once per event.
 *
 * Two schedules can ask for this: the weekly one aimed at the registration time, and the
 * every-few-minutes attendee check. Either is enough on its own, so a schedule that is
 * late, missing or mis-set no longer means a silent week. The lock and the recorded slug
 * are what keep two callers arriving together from posting twice.
 */
import { env } from '$env/dynamic/private';
import { sendMessage, buildAnnouncementMessage } from '$lib/server/discord';
import { getDiscordConfig, saveDiscordConfig, acquireLock, releaseLock } from '$lib/server/store';
import { setRegistrationPublished } from '$lib/server/startgg-admin';
import { gql } from '$lib/server/startgg';
import { ANNOUNCEMENT_CATCH_UP_MINUTES } from '$lib/balrog-schedule';

const LOCK = 'lock:registration-open';

const ALERT_LOCK = 'lock:registration-open-alert';
const TALK_TO_BALROG = '1317322917129879562';

export interface RegistrationOpenResult { posted: boolean; summary: string }

/**
 * Open registration on StartGG for the event. Returns null on success, or what went wrong.
 *
 * The number of people registered beforehand (the TOs) is saved before the doors open and
 * only once per event, so a retry after a half-finished attempt cannot count the first
 * public registrants as TOs. If registration turns out to be open already, someone opened
 * it by hand at a time the hub did not see, and no count is recorded at all.
 */
async function openRegistration(eventSlug: string, countAlreadyRecorded: boolean): Promise<string | null> {
	try {
		const slugMatch = eventSlug.match(/tournament\/([^/]+)/);
		if (!slugMatch) return 'the event slug has no tournament in it';
		const tData = await gql<{ tournament: { id: number; numAttendees: number | null; isRegistrationOpen: boolean | null } }>(
			'query($slug:String!){tournament(slug:$slug){id numAttendees isRegistrationOpen}}',
			{ slug: slugMatch[1] }
		);
		const tournament = tData?.tournament;
		if (!tournament?.id) return 'tournament not found on StartGG';

		if (!countAlreadyRecorded) {
			await saveDiscordConfig({
				attendeesAtOpen: tournament.isRegistrationOpen || typeof tournament.numAttendees !== 'number' ? null : tournament.numAttendees,
				attendeesAtOpenFor: eventSlug
			});
		}
		const result = await setRegistrationPublished(tournament.id, true);
		if (!result.ok) return result.error ?? 'StartGG refused to open registration';
		await saveDiscordConfig({ registrationOpenedEventSlug: eventSlug });
		return null;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

export async function openRegistrationAndAnnounce(): Promise<RegistrationOpenResult> {
	if (!(await acquireLock(LOCK, 120))) return { posted: false, summary: 'announcement: another call is posting it' };
	try {
		// Read inside the lock: the other caller may have just finished.
		const config = await getDiscordConfig();
		if (!config.eventSlug) return { posted: false, summary: 'announcement skipped (no event slug configured)' };
		const opened = config.registrationOpenedEventSlug === config.eventSlug;
		const announced = config.announcedEventSlug === config.eventSlug;
		if (opened && announced) return { posted: false, summary: 'announcement: already posted for this event' };

		const notes: string[] = [];
		// Opening and announcing are tracked separately: an announcement sent by hand must
		// not stop registration from being opened at the registration time.
		if (!opened) {
			const failure = await openRegistration(config.eventSlug, config.attendeesAtOpenFor === config.eventSlug);
			if (failure) {
				// Weekly events are created with registration closed, so announcing now would
				// send everyone to a shut page. Say so where a TO will see it and try again on
				// the next call; a TO can also open it by hand and press Send Now.
				notes.push(failure);
				if (await acquireLock(ALERT_LOCK, 600)) {
					await sendMessage(
						TALK_TO_BALROG,
						`⚠️ Could not open registration for \`${config.eventSlug}\`: ${failure}. ` +
						(announced
							? `The announcement already went out, so people will find it closed. `
							: `The announcement is held back. `) +
						`I'll retry for ${ANNOUNCEMENT_CATCH_UP_MINUTES} minutes after the registration time; ` +
						`after that, open registration on StartGG${announced ? '' : ' and use Send Now'}.`
					).catch(() => {});
				}
				return { posted: false, summary: [...notes, announced ? 'registration still closed' : 'announcement held back'].join('; ') };
			}
			notes.push('registration opened');
		}
		if (announced) return { posted: false, summary: [...notes, 'announcement: already posted for this event'].join('; ') };

		const channel = (env as Record<string, string | undefined>)['DISCORD_CHANNEL_ANNOUNCE'] ?? '1066863301885173800';
		const message = buildAnnouncementMessage(config.eventSlug, config.attendeeCap, config.announcementTemplate);
		try {
			await sendMessage(channel, message);
		} catch (e) {
			// Not recorded as posted, so the next call inside the window tries again. By now
			// registration is open with nobody told, so a TO needs to hear about it.
			const reason = e instanceof Error ? e.message : String(e);
			notes.push(`announcement failed: ${reason}`);
			if (await acquireLock(ALERT_LOCK, 600)) {
				await sendMessage(
					TALK_TO_BALROG,
					`⚠️ Registration for \`${config.eventSlug}\` is open but I could not post the announcement: ${reason}. ` +
					`I'll retry for ${ANNOUNCEMENT_CATCH_UP_MINUTES} minutes after the registration time; Send Now on the dashboard posts it by hand.`
				).catch(() => {});
			}
			return { posted: false, summary: notes.join('; ') };
		}
		// The post is out. If this record cannot be written the next call would post it again,
		// so try more than once before giving up.
		for (let attempt = 0; attempt < 3; attempt++) {
			try { await saveDiscordConfig({ announcedEventSlug: config.eventSlug }); break; }
			catch (e) { if (attempt === 2) notes.push(`could not record the announcement: ${e instanceof Error ? e.message : String(e)}`); }
		}
		notes.push('announcement sent');
		return { posted: true, summary: notes.join('; ') };
	} finally {
		await releaseLock(LOCK);
	}
}
