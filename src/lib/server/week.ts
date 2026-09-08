// Which week the site opens on.
//
// A game week is not a calendar week. Saturday is the show, Sunday through Tuesday are
// for seeing how it went, and on Wednesday the next slate is what matters. So until
// Wednesday (Eastern) the site opens on the week that just played, and from Wednesday
// on it opens on the week coming up. Every other week is a tab away.

import { one } from './db.ts';

export type WeekRef = { season: number; week: number };

const ZONE = 'America/New_York';

/** Week of the next kickoff, falling back to the latest week we have. */
export async function currentWeek(at?: Date): Promise<WeekRef> {
	const now = at ? '?::timestamptz' : 'now()';
	const args = at ? [at.toISOString()] : [];
	const next = await one<WeekRef>(
		`SELECT season, week FROM games WHERE start >= ${now} - interval '6 hours' ORDER BY start LIMIT 1`,
		...args
	);
	return (
		next ??
		(await one<WeekRef>('SELECT season, week FROM games ORDER BY season DESC, week DESC LIMIT 1')) ?? {
			season: (at ?? new Date()).getFullYear(),
			week: 1
		}
	);
}

/**
 * The week that just played: whichever week owns the last kickoff before the most
 * recent Sunday at midnight Eastern. Anchoring on Sunday rather than on "now" is what
 * keeps a Tuesday-night MACtion game from counting as last week's football.
 */
export async function lastPlayedWeek(at?: Date): Promise<WeekRef | undefined> {
	const now = at ? '?::timestamptz' : 'now()';
	const args = at ? [at.toISOString()] : [];
	return one<WeekRef>(
		`WITH et AS (SELECT ${now} AT TIME ZONE '${ZONE}' AS t)
     SELECT g.season, g.week
       FROM games g, et
      WHERE g.start < (date_trunc('day', et.t) - make_interval(days => extract(dow FROM et.t)::int))
                      AT TIME ZONE '${ZONE}'
      ORDER BY g.start DESC
      LIMIT 1`,
		...args
	);
}

/** Sunday, Monday or Tuesday, Eastern. */
export function lookingBack(at = new Date()): boolean {
	const day = at.toLocaleString('en-US', { weekday: 'short', timeZone: ZONE });
	return day === 'Sun' || day === 'Mon' || day === 'Tue';
}

/** Last week until Wednesday, then the week ahead. */
export async function defaultWeek(at?: Date): Promise<WeekRef> {
	if (lookingBack(at)) {
		const last = await lastPlayedWeek(at);
		if (last) return last;
	}
	return currentWeek(at);
}

/* ponytail: one assert-based self-check instead of a test framework. Needs a database
   with the 2026 opening weeks loaded. Run with:
   DATABASE_URL=... node --experimental-strip-types src/lib/server/week.ts */
export async function selfTest() {
	const a: typeof import('node:assert').strict = (await import('node:assert')).strict;
	// Week 1 of 2026 ran Thu Sep 3 to Mon Sep 7 (Labor Day). Week 2 kicks off Thu Sep 10.
	const et = (s: string) => new Date(s + '-04:00');
	const week = async (s: string) => (await defaultWeek(et(s))).week;

	a.equal(await week('2026-09-05T15:00'), 1, 'Saturday of week 1 is week 1');
	a.equal(await week('2026-09-06T01:00'), 1, 'just after midnight Sunday, the late game is still on');
	a.equal(await week('2026-09-06T12:00'), 1, 'Sunday looks back at week 1');
	a.equal(await week('2026-09-07T20:00'), 1, 'so does Labor Day Monday, with its own game still to come');
	a.equal(await week('2026-09-08T12:00'), 1, 'Tuesday still looks back');
	a.equal(await week('2026-09-08T23:59'), 1, 'right up to midnight');
	a.equal(await week('2026-09-09T00:01'), 2, 'Wednesday looks ahead to week 2');
	a.equal(await week('2026-09-12T23:00'), 2, 'Saturday night of week 2 is still week 2');
	a.equal(await week('2026-09-13T12:00'), 2, 'Sunday looks back at week 2');
	a.equal(await week('2026-09-16T12:00'), 3, 'and Wednesday looks ahead to week 3');

	a.equal(lookingBack(et('2026-09-08T23:59')), true);
	a.equal(lookingBack(et('2026-09-09T00:00')), false);
	// A Tuesday 11 PM Eastern is already Wednesday in UTC; the rule is Eastern.
	a.equal(lookingBack(new Date('2026-09-09T03:00Z')), true, 'Tuesday 11 PM ET is still Tuesday');

	console.log('week self-test OK');
	const { pool } = await import('./db.ts');
	await pool.end();
}

if (typeof process !== 'undefined' && process.argv?.[1]?.endsWith('week.ts')) selfTest();
