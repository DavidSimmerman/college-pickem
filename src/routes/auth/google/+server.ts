import { redirect, error } from '@sveltejs/kit';
import { authUrl, configured, newState } from '$lib/server/google';
import type { RequestHandler } from './$types';

/**
 * Start the Google flow. Signed in already, this links Google to the current account
 * instead of making a second one — g_link tells the callback that was the intent. It is
 * only a yes/no: whose account to link is the session's to say, never the cookie's.
 */
export const GET: RequestHandler = ({ url, cookies, locals }) => {
	if (!configured()) error(503, 'Google sign-in is not configured on this server');

	const state = newState();
	cookies.set('g_state', state, {
		path: '/auth/google',
		httpOnly: true,
		sameSite: 'lax', // survives Google's top-level GET redirect back to us
		secure: url.protocol === 'https:',
		maxAge: 600
	});
	cookies.set('g_link', locals.player ? '1' : '', {
		path: '/auth/google',
		httpOnly: true,
		sameSite: 'lax',
		secure: url.protocol === 'https:',
		maxAge: 600
	});
	redirect(303, authUrl(url.origin, state));
};
