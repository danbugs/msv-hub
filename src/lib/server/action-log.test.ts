import { describe, it, expect } from 'vitest';
import { formatRiskyAction, whoFromEmail, UNDO_FROM_DASHBOARD } from './action-log';

describe('formatRiskyAction', () => {
	it('names who, what and where, and points at Undo', () => {
		const text = formatRiskyAction(whoFromEmail('to@example.com'), 'Sync from StartGG (Swiss)', 'Microspacing Vancouver #161');
		expect(text).toBe('🛠️ **to** used **Sync from StartGG (Swiss)** on Microspacing Vancouver #161. If that was a mistake, press **Undo** at the top of the Swiss or Brackets page (it rolls back the hub, not StartGG).');
	});
	it('takes another hint, or none', () => {
		expect(formatRiskyAction('a', 'Delete tournament', 'T', UNDO_FROM_DASHBOARD)).toContain('Undo history');
		expect(formatRiskyAction('a', 'X', undefined, '')).toBe('🛠️ **a** used **X**.');
		expect(whoFromEmail(undefined)).toBe('someone');
	});
});
