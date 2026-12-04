import { describe, it, expect } from 'vitest';
import {
	isAnnouncementDue, isAnnouncementDueForFrequentCheck, minutesAfterRegistrationTime,
	minutesFromRegistrationTime, nextRegistrationTime, publicRegistrants
} from './balrog-schedule';

const wed830 = { registrationDay: 'wed', registrationHour: 8, registrationMinute: 30 };
const at = (iso: string) => new Date(iso).getTime();

describe('registration announcement timing', () => {
	it('is due when the scheduler calls at 15:30 UTC on a Wednesday, winter and summer', () => {
		// Dec 2 2026 is the call the hub skipped: it read 15:30 UTC as 7:30 AM.
		for (const iso of ['2026-12-02T15:30:04Z', '2026-12-09T15:30:04Z', '2027-01-13T15:30:09Z', '2027-07-07T15:30:02Z']) {
			expect(isAnnouncementDue(at(iso), wed830), iso).toBe(true);
		}
	});

	it('is not due an hour either side, or on another day', () => {
		expect(isAnnouncementDue(at('2026-12-09T16:30:00Z'), wed830)).toBe(false);
		expect(isAnnouncementDue(at('2026-12-09T14:30:00Z'), wed830)).toBe(false);
		expect(minutesFromRegistrationTime(at('2026-12-10T15:30:00Z'), wed830)).toBe(1440);
	});

	it('tolerates a scheduler that is a few minutes late, not more', () => {
		expect(isAnnouncementDue(at('2026-12-09T15:44:00Z'), wed830)).toBe(true);
		expect(isAnnouncementDue(at('2026-12-09T15:46:00Z'), wed830)).toBe(false);
	});

	it('finds the next registration time', () => {
		expect(new Date(nextRegistrationTime(at('2026-12-03T06:00:00Z'), wed830)).toISOString()).toBe('2026-12-09T15:30:00.000Z');
		// Asked on the day itself, before and after.
		expect(new Date(nextRegistrationTime(at('2026-12-09T15:00:00Z'), wed830)).toISOString()).toBe('2026-12-09T15:30:00.000Z');
		expect(new Date(nextRegistrationTime(at('2026-12-09T15:30:00Z'), wed830)).toISOString()).toBe('2026-12-16T15:30:00.000Z');
		expect(isAnnouncementDue(nextRegistrationTime(at('2026-12-03T06:00:00Z'), wed830), wed830)).toBe(true);
	});
});

describe('the every-five-minutes check as a second way to open registration', () => {
	it('counts minutes before and after the registration time', () => {
		expect(minutesAfterRegistrationTime(at('2026-12-09T15:30:00Z'), wed830)).toBe(0);
		expect(minutesAfterRegistrationTime(at('2026-12-09T15:25:00Z'), wed830)).toBe(-5);
		expect(minutesAfterRegistrationTime(at('2026-12-09T15:45:00Z'), wed830)).toBe(15);
		// It measures to the nearest registration time: two days after one, three before the next.
		expect(minutesAfterRegistrationTime(at('2026-12-11T15:30:00Z'), wed830)).toBe(2880);
		expect(minutesAfterRegistrationTime(at('2026-12-13T15:30:00Z'), wed830)).toBe(-4320);
		// Across the Saturday/Sunday boundary, where the day number wraps.
		expect(minutesAfterRegistrationTime(at('2026-12-13T07:01:00Z'), { registrationDay: 'sun', registrationHour: 0, registrationMinute: 0 })).toBe(1);
		expect(minutesAfterRegistrationTime(at('2026-12-13T06:59:00Z'), { registrationDay: 'sun', registrationHour: 0, registrationMinute: 0 })).toBe(-1);
	});

	it('never posts early, and posts on any call in the twenty minutes after', () => {
		const calls = ['15:15', '15:20', '15:25', '15:30', '15:35', '15:40', '15:45', '15:50', '15:55'];
		const due = calls.filter((hhmm) => isAnnouncementDueForFrequentCheck(at(`2026-12-09T${hhmm}:02Z`), wed830));
		expect(due).toEqual(['15:30', '15:35', '15:40', '15:45', '15:50']);
		// Not on another day at the same time.
		expect(isAnnouncementDueForFrequentCheck(at('2026-12-10T15:30:02Z'), wed830)).toBe(false);
	});
});

describe('who counts as a public registrant', () => {
	// MSV #159 as StartGG exported it: three TOs at creation, then the public from the
	// moment registration opened (8:42 AM in Vancouver, printed by StartGG as 7:44).
	const row = (tag: string, registeredAt: string) => ({ gamerTag: tag, discordId: '', registeredAt });
	const msv159 = [
		row('to1', 'December 1 2026 8:00 am'), row('to2', 'December 1 2026 8:00 am'), row('to3', 'December 1 2026 8:00 am'),
		row('to4', 'December 1 2026 4:50 pm'),
		row('first', 'December 2 2026 7:44 am'), row('second', 'December 2 2026 7:44 am'), row('third', 'December 2 2026 7:45 am'),
		row('late', 'December 2 2026 8:31 am'), row('later', 'December 2 2026 9:40 am')
	];

	it('goes by the count at opening when the hub recorded it', () => {
		expect(publicRegistrants(msv159, 'wed', 4).map((a) => a.gamerTag)).toEqual(['first', 'second', 'third', 'late', 'later']);
	});

	it('otherwise keeps everyone dated on the registration day, whatever hour StartGG prints', () => {
		expect(publicRegistrants(msv159, 'wed').map((a) => a.gamerTag)).toEqual(['first', 'second', 'third', 'late', 'later']);
		expect(publicRegistrants(msv159, 'wed', null)[0].gamerTag).toBe('first');
	});

	it('ignores a recorded count that cannot be right', () => {
		expect(publicRegistrants(msv159, 'wed', 99)[0].gamerTag).toBe('first');
	});
});
