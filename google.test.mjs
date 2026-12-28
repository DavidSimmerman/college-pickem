// Which player a finished Google sign-in may act on. Run: node google.test.mjs
// Loads the real callback route through vite and stands in for its two outside
// parties, Google's token endpoint and Postgres, so it needs neither.
import assert from 'node:assert/strict';
import { createServer } from 'vite';

process.env.DATABASE_URL ??= 'postgres://unused';
process.env.GOOGLE_CLIENT_ID = 'test';
process.env.GOOGLE_CLIENT_SECRET = 'test';

const vite = await createServer({
	server: { middlewareMode: true, hmr: false, ws: false, watch: null },
	appType: 'custom',
	logLevel: 'error'
});

const realFetch = globalThis.fetch;
try {
	const { pool } = await vite.ssrLoadModule('/src/lib/server/db.ts');
	const { GET } = await vite.ssrLoadModule('/src/routes/auth/google/callback/+server.ts');
	const start = await vite.ssrLoadModule('/src/routes/auth/google/+server.ts');

	let writes = [];
	pool.query = async (sql, params) => {
		if (!/^\s*SELECT/i.test(sql)) writes.push({ sql, params });
		return { rows: /^INSERT INTO players/.test(sql) ? [{ id: 9 }] : [], rowCount: 1 };
	};
	const claims = Buffer.from(JSON.stringify({ sub: 'google-sub', email: 'm@example.com', name: 'Mallory' }));
	globalThis.fetch = async () => Response.json({ id_token: `x.${claims.toString('base64url')}.x` });

	/** Run a route with these cookies and this session; report where it went and what it wrote. */
	const visit = async (handler, path, jar, player) => {
		writes = [];
		const set = {};
		const cookies = {
			get: (k) => jar[k],
			set: (k, v) => void (set[k] = v),
			delete: () => {}
		};
		const url = new URL(path, 'http://localhost');
		const to = await handler({ url, cookies, locals: { player } }).catch((e) => e);
		assert.equal(to.status, 303, `expected a redirect, got ${to.stack ?? to}`);
		const linked = writes.filter((w) => /^UPDATE players SET google_sub/.test(w.sql)).map((w) => w.params.at(-1));
		const session = writes.find((w) => /^INSERT INTO sessions/.test(w.sql))?.params[1];
		return { to: to.location, set, linked, session, writes };
	};
	const callback = (link, player) =>
		visit(GET, '/auth/google/callback?code=c&state=s', { g_state: 's', g_link: link }, player);
	const alice = { id: 1, name: 'Alice' };
	const bob = { id: 2, name: 'Bob' };

	// ---- signed out with a forged g_link: nobody's account is touched
	for (const forged of ['1', '2', 'x']) {
		const r = await callback(forged, null);
		assert.deepEqual(r.writes, [], `g_link=${forged} with no session must not write anything`);
		assert.equal(r.set.sid, undefined, `g_link=${forged} with no session must not sign anyone in`);
		assert.match(r.to, /^\/login\?e=.+/, 'and it says why');
	}
	console.log('✓ forged g_link refused when signed out');

	// ---- signed in with a forged g_link: only ever your own account
	const other = await callback('1', bob);
	assert.deepEqual([other.linked, other.session], [[2], 2]);
	console.log('✓ forged g_link cannot reach another player');

	// ---- the honest round trip still links, using whatever the start route set
	const begun = await visit(async (e) => start.GET(e), '/auth/google', {}, alice);
	const own = await callback(begun.set.g_link, alice);
	assert.deepEqual([own.linked, own.session, own.to], [[1], 1, '/me']);
	console.log('✓ connecting Google from My Picks links your own account');

	// ---- and signing in fresh, with nothing to link, still makes an account
	const fresh = await visit(async (e) => start.GET(e), '/auth/google', {}, null);
	const made = await callback(fresh.set.g_link, null);
	assert.deepEqual([made.linked, made.session, made.to], [[], 9, '/']);
	console.log('✓ signing in with Google while signed out still works');
} finally {
	globalThis.fetch = realFetch;
	await vite.close();
}
