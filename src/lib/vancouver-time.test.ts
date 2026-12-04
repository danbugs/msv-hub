import { describe, it, expect } from 'vitest';
import { vancouverWallClock, vancouverToUnix, startggDisplayTimeToUnix } from './vancouver-time';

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
		expect(new Date(vancouverToUnix(2027, 7, 12, 18) * 1000).toISOString()).toBe('2027-07-13T01:00:00.000Z');
	});

	it('stores event times so StartGG shows the hour asked for', () => {
		// MSV #158 and #159: stored at 02:00 UTC, shown by StartGG as "6:00 PM PST".
		expect(new Date(startggDisplayTimeToUnix(2026, 11, 30, 18) * 1000).toISOString()).toBe('2026-12-01T02:00:00.000Z');
		expect(new Date(startggDisplayTimeToUnix(2026, 12, 7, 18) * 1000).toISOString()).toBe('2026-12-08T02:00:00.000Z');
		// In summer StartGG's old rules and the real clock agree.
		expect(new Date(startggDisplayTimeToUnix(2027, 7, 12, 18) * 1000).toISOString()).toBe('2027-07-13T01:00:00.000Z');
		expect(startggDisplayTimeToUnix(2027, 7, 12, 18)).toBe(vancouverToUnix(2027, 7, 12, 18));
	});

	it('reads back as the hour asked for, every hour of every day, clock-change Sundays included', () => {
		const oldRules = new Intl.DateTimeFormat('en-US', {
			timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric'
		});
		const readBack = (unix: number) => {
			const parts = Object.fromEntries(oldRules.formatToParts(new Date(unix * 1000)).map((p) => [p.type, p.value]));
			return `${parts.year}-${parts.month}-${parts.day} ${Number(parts.hour)}`;
		};
		// The spring Sundays have no 2 AM at all: nothing can be stored to read back as it.
		const springForward = new Set(['2026-3-8', '2027-3-14']);
		const wrong: string[] = [];
		for (let d = Date.UTC(2026, 0, 1); d < Date.UTC(2028, 0, 1); d += 86_400_000) {
			const day = new Date(d);
			const [y, m, dd] = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
			for (let hour = 0; hour < 24; hour++) {
				if (hour === 2 && springForward.has(`${y}-${m}-${dd}`)) continue;
				if (readBack(startggDisplayTimeToUnix(y, m, dd, hour)) !== `${y}-${m}-${dd} ${hour}`) wrong.push(`${y}-${m}-${dd} ${hour}`);
			}
		}
		expect(wrong).toEqual([]);
		// The two cases a review caught: 9 AM on a spring Sunday, 8 AM on an autumn one.
		expect(new Date(startggDisplayTimeToUnix(2027, 3, 14, 9) * 1000).toISOString()).toBe('2027-03-14T16:00:00.000Z');
		expect(new Date(startggDisplayTimeToUnix(2027, 11, 7, 8) * 1000).toISOString()).toBe('2027-11-07T16:00:00.000Z');
	});
});
