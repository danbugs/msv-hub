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

const LOCK = 'lock:registration-open';

export interface RegistrationOpenResult { posted: boolean; summary: string }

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
			try {
				const slugMatch = config.eventSlug.match(/tournament\/([^/]+)/);
				if (slugMatch) {
					const tData = await gql<{ tournament: { id: number; numAttendees: number | null } }>(
						'query($slug:String!){tournament(slug:$slug){id numAttendees}}',
						{ slug: slugMatch[1] }
					);
					if (tData?.tournament?.id) {
						const openResult = await setRegistrationPublished(tData.tournament.id, true);
						if (openResult.ok) {
							// Whoever is registered before the doors open is a TO, not a fast registrant.
							await saveDiscordConfig({
								registrationOpenedEventSlug: config.eventSlug,
								...(typeof tData.tournament.numAttendees === 'number' && { attendeesAtOpen: tData.tournament.numAttendees })
							});
						}
						notes.push(openResult.ok ? 'registration opened' : `open reg failed: ${openResult.error}`);
					} else {
						notes.push('open reg failed: tournament not found on StartGG');
					}
				}
			} catch (e) {
				notes.push(`open reg error: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		if (announced) return { posted: false, summary: [...notes, 'announcement: already posted for this event'].join('; ') };

		const channel = (env as Record<string, string | undefined>)['DISCORD_CHANNEL_ANNOUNCE'] ?? '1066863301885173800';
		const message = buildAnnouncementMessage(config.eventSlug, config.attendeeCap, config.announcementTemplate);
		try {
			await sendMessage(channel, message);
		} catch (e) {
			// Not recorded as posted, so the next call inside the window tries again.
			notes.push(`announcement failed: ${e instanceof Error ? e.message : String(e)}`);
			return { posted: false, summary: notes.join('; ') };
		}
		await saveDiscordConfig({ announcedEventSlug: config.eventSlug });
		notes.push('announcement sent');
		return { posted: true, summary: notes.join('; ') };
	} finally {
		await releaseLock(LOCK);
	}
}
