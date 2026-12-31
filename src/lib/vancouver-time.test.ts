import { describe, it, expect } from 'vitest';
import { vancouverWallClock, vancouverToUnix } from './vancouver-time';

describe('Vancouver time', () => {
	it('is UTC-7 in winter as well as summer', () => {
		// Wednesday 8:30 AM in Vancouver is 15:30 UTC on both dates.
		for (const iso of ['2026-12-09T15:30:00Z', '2027-07-07T15:30:00Z']) {
			const local = vancouverWallClock(new Date(iso));
			expect([local.getUTCDay(), local.getUTCHours(), local.getUTCMinutes()]).toEqual([3, 8, 30]);
		}
	});

	it('puts a Monday 6 PM start at 01:00 UTC on Tuesday, all year', () => {
		expect(new Date(vancouverToUnix(2026, 12, 14, 18) * 1000).toISOString()).toBe('2026-12-15T01:00:00.000Z');
		// MSV #161, as StartGG shows it: "January 4th 2027 at 6:00 PM PDT".
		expect(vancouverToUnix(2027, 1, 4, 18)).toBe(1799110800);
		expect(new Date(vancouverToUnix(2027, 7, 12, 18) * 1000).toISOString()).toBe('2027-07-13T01:00:00.000Z');
	});
});
