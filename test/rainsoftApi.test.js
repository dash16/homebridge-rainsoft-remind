'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const RainsoftApi = require('../lib/rainsoftApi.js');

const DEVICE = {
	id: 42, name: 'EC5', model: 'EC5', unitSizeName: '75', resinTypeName: 'TYPE CV',
	systemStatusName: 'Normal', saltLbs: 200, maxSalt: 250, capacityRemaining: 77, serialNumber: 1234567,
};

// Mock RainSoft API. `overrides` maps a path to (req, res, body) => [status, json, headers] (or undefined to stall).
async function setup(t, overrides = {}) {
	const calls = [];
	const routes = {
		'/login': () => [200, { authentication_token: 'good' }],
		'/customer': () => [200, { id: 5 }],
		'/locations/5': () => [200, { locationListData: [{ id: 1, devices: [] }, { id: 2, devices: [DEVICE] }] }],
		'/device/42': () => [200, DEVICE],
		...overrides,
	};
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', (c) => { body += c; });
		req.on('end', () => {
			calls.push(`${req.method} ${req.url}`);
			const result = routes[req.url]?.(req, body);
			if (!result) return; // stall
			res.writeHead(result[0], { 'Content-Type': 'application/json', ...result[2] });
			res.end(JSON.stringify(result[1]));
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });

	const logs = [];
	const record = (...args) => logs.push(args.join(' '));
	const log = { info: record, warn: record, error: record, debug: record };
	const api = new RainsoftApi(log, { baseURL: `http://127.0.0.1:${server.address().port}`, timeoutMs: 200 });
	return { api, calls, logs };
}

const ctx = (extra) => ({ email: 'a+b@example.com', password: 'p&ss=%', deviceId: 42, ...extra });

test('login form-encodes credentials', async (t) => {
	let seen;
	const { api } = await setup(t, {
		'/login': (_req, body) => { seen = new URLSearchParams(body); return [200, { authentication_token: 'good' }]; },
	});
	assert.equal(await api.login('a+b@example.com', 'p&ss=%'), 'good');
	assert.equal(seen.get('email'), 'a+b@example.com');
	assert.equal(seen.get('password'), 'p&ss=%');
});

test('rejected login reports the reason', async (t) => {
	const { api, logs } = await setup(t, { '/login': () => [400, { errors: 'email or password incorrect' }] });
	assert.equal(await api.login('a', 'b'), null);
	assert.match(logs.join('\n'), /HTTP 400 \(email or password incorrect\)/);
});

test('discovery finds a device outside the first location', async (t) => {
	const { api } = await setup(t);
	const acct = await api.discoverAccount('a', 'b');
	assert.equal(acct.deviceId, 42);
	assert.equal(acct.prettyModel, 'EC5-75-CV');
	assert.equal(acct.serialNumber, '1234567');
});

test('snapshot normalizes readings, including numeric strings', async (t) => {
	const { api } = await setup(t, {
		'/device/42': () => [200, { ...DEVICE, saltLbs: '200', maxSalt: '250', capacityRemaining: '77' }],
	});
	const snap = await api.fetchDeviceSnapshot(ctx());
	assert.equal(snap.saltPct, 80);
	assert.equal(snap.capacityRemaining, 77);
});

test('missing readings are null, not 0', async (t) => {
	const { api } = await setup(t, { '/device/42': () => [200, { systemStatusName: 'Normal' }] });
	const snap = await api.fetchDeviceSnapshot(ctx());
	assert.equal(snap.saltPct, null);
	assert.equal(snap.capacityRemaining, null);
});

test('a stale token triggers one re-login', async (t) => {
	const { api, calls } = await setup(t, {
		'/device/42': (req) => (req.headers['x-remind-auth-token'] === 'good' ? [200, DEVICE] : [400, {}]),
	});
	const c = ctx({ authToken: 'stale' });
	assert.equal((await api.fetchDeviceSnapshot(c)).saltPct, 80);
	assert.equal(c.authToken, 'good');
	assert.deepEqual(calls, ['GET /device/42', 'POST /login', 'GET /device/42']);
});

for (const [name, handler] of [
	['stalls', () => undefined],
	['fails', () => [500, {}]],
	['is unrecognized', () => [200, { something: 1 }]],
]) {
	test(`falls back to /locations when /device ${name}`, async (t) => {
		const { api } = await setup(t, { '/device/42': handler });
		assert.equal((await api.fetchDeviceSnapshot(ctx())).saltPct, 80);
	});
}

test('total failure returns null and names the network error', async (t) => {
	const stall = () => undefined;
	const { api, logs } = await setup(t, { '/device/42': stall, '/customer': stall });
	const c = ctx({ authToken: 'x' });
	assert.equal(await api.fetchDeviceSnapshot(c), null);
	assert.equal(c.authToken, undefined);
	assert.match(logs.join('\n'), /ECONNABORTED|ETIMEDOUT/);
});

test('redirects are not followed, so credentials stay on the RainSoft host', async (t) => {
	const received = [];
	const other = http.createServer((req, res) => { received.push(req.url); res.end('{}'); });
	await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
	t.after(() => other.close());
	const redirect = (req) => [307, {}, { Location: `http://localhost:${other.address().port}${req.url}` }];

	const { api } = await setup(t, { '/login': redirect, '/device/42': redirect, '/customer': redirect });
	assert.equal(await api.login('a', 'secret'), null);
	assert.equal(await api.fetchDeviceSnapshot(ctx({ authToken: 'token' })), null);
	assert.deepEqual(received, []);
});

test('unsafe text and wrong types are cleaned', async (t) => {
	const { api } = await setup(t, {
		'/device/42': () => [200, {
			...DEVICE,
			name: 'A'.repeat(5000),
			systemStatusName: 'Normal\n[fake] line \u001b[31m',
			firmwareVersion: { a: 1 },
			lastRegenDate: '<img src=x>',
			dealer: { name: ['x'], phone: { x: 1 }, email: 'd@example.com' },
		}],
	});
	const snap = await api.fetchDeviceSnapshot(ctx());
	assert.equal(snap.displayName.length, 64);
	assert.equal(snap.systemStatusName, 'Normal [fake] line [31m');
	assert.equal(snap.firmware, null);
	assert.equal(snap.lastRegenDate, null);
	assert.equal(snap.dealerName, null);
	assert.equal(snap.dealerPhone, null);
	assert.equal(snap.dealerEmail, 'd@example.com');
});

test('oversized responses are rejected', async (t) => {
	const { api, logs } = await setup(t, { '/device/42': () => [200, { ...DEVICE, pad: 'x'.repeat(2 * 1024 * 1024) }] });
	assert.equal((await api.getDeviceStatus('token', 42)).status, 0);
	assert.match(logs.join('\n'), /maxContentLength/);
});

test('a deviceId that could alter the request path is refused', async (t) => {
	const { api, calls } = await setup(t);
	assert.equal(await api.fetchDeviceSnapshot(ctx({ deviceId: '../customer' })), null);
	assert.deepEqual(calls, []);
});

test('vacation mode and water use are read, or null when missing', async (t) => {
	const { api } = await setup(t, {
		'/device/42': () => [200, { ...DEVICE, isVacationMode: true, dailyWaterUse: '75', water28Day: 2100, lifeTimeFlow: -1 }],
	});
	const snap = await api.fetchDeviceSnapshot(ctx());
	assert.equal(snap.vacationMode, true);
	assert.equal(snap.waterDaily, 75);
	assert.equal(snap.water28Day, 2100);
	assert.equal(snap.waterSinceRegen, null);
	assert.equal(snap.waterLifetime, null);
});

test('vacation change logs in again on a stale token and sends the setting', async (t) => {
	const bodies = [];
	const { api, calls } = await setup(t, {
		'/device/42/setting_changes': (req, body) => {
			bodies.push(body);
			return req.headers['x-remind-auth-token'] === 'good' ? [200, {}] : [401, {}];
		},
	});
	assert.equal(await api.setVacationMode(ctx({ authToken: 'stale' }), true), true);
	assert.deepEqual(calls, ['POST /device/42/setting_changes', 'POST /login', 'POST /device/42/setting_changes']);
	const [change] = JSON.parse(new URLSearchParams(bodies[1]).get('settingChanges'));
	assert.equal(change.vacation_mode, '1');
	assert.ok(!Number.isNaN(Date.parse(change.set_at)));
});

test('a rejected or stalled vacation change returns false', async (t) => {
	const { api } = await setup(t, { '/device/42/setting_changes': () => [500, {}] });
	assert.equal(await api.setVacationMode(ctx(), false), false);
	const stalled = await setup(t, { '/device/42/setting_changes': () => undefined });
	assert.equal(await stalled.api.setVacationMode(ctx(), false), false);
});
