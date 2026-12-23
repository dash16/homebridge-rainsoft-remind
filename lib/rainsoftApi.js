'use strict';

const axios = require('axios');

const DEFAULT_BASE_URL = 'https://remind.rainsoft.com/api/remindapp/v2';
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TEXT_LENGTH = 64; // HomeKit's limit for string values

function logAxiosError(log, prefix, err) {
	// No HTTP response means a network-level failure (DNS, TLS, timeout), so report its cause
	const detail = err?.response
		? `HTTP ${err.response.status}`
		: [err?.code, err?.message || String(err)].filter(Boolean).join(' ');
	log.error(`[rainsoft-remind][API] ${prefix}: ${detail}`);
}

// RainSoft answers 400 (not 401) for a stale token; treat all of these as "log in again"
function isAuthFailure(status) {
	return status === 400 || status === 401 || status === 403;
}

// API text reaches logs, HomeKit and the settings page. Accept only strings and
// numbers, drop control/invisible characters and limit the length; else null.
function cleanText(value, maxLength = MAX_TEXT_LENGTH) {
	if (typeof value !== 'string' && !Number.isFinite(value)) return null;
	const text = String(value).slice(0, maxLength * 4)
		.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
		.trim();
	return Array.from(text).slice(0, maxLength).join('').trim() || null;
}

function cleanDate(value) {
	const text = cleanText(value);
	return text && !Number.isNaN(Date.parse(text)) ? text : null;
}

// Ids go into request paths, so allow only plain identifiers
function isValidId(value) {
	return (typeof value === 'string' || typeof value === 'number') && /^[\w-]{1,64}$/.test(String(value));
}

// Accept numbers and numeric strings; anything else is "unknown" (null), never 0
function toNumber(value) {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'string' && value.trim() !== '') {
		const n = Number(value);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

// true/false, or null when not reported
function toBool(value) {
	if (value === true || value === 1 || value === '1' || value === 'true') return true;
	if (value === false || value === 0 || value === '0' || value === 'false') return false;
	return null;
}

// Water volumes are in gallons
function toGallons(value) {
	const n = toNumber(value);
	return n !== null && n >= 0 ? n : null;
}

function clampPct(n) {
	return n === null ? null : Math.max(0, Math.min(100, n));
}

function buildPrettyModel(device) {
	const base = cleanText(device.model) || 'RainSoft';
	const size = cleanText(device.unitSizeName);
	const resin = (cleanText(device.resinTypeName) || '').replace(/^TYPE\s*/i, '');
	return cleanText([base, size, resin].filter(Boolean).join('-'));
}

//
// ### 🧩 normalizeDevice: RainSoft device object -> plugin snapshot
// Returns null if the payload has none of the readings we need, so that an
// unexpected response is reported instead of showing up as 0% salt.
//
function normalizeDevice(data, deviceId) {
	if (!data || typeof data !== 'object') return null;

	const salt = toNumber(data.saltLbs);
	const maxSalt = toNumber(data.maxSalt);
	const capacity = toNumber(data.capacityRemaining);
	const status = cleanText(data.systemStatusName);
	if (salt === null && capacity === null && !status) return null;

	return {
		displayName: cleanText(data.name) || cleanText(data.model) || 'RainSoft',
		serialNumber: cleanText(data.serialNumber) || cleanText(deviceId) || 'Unknown',
		prettyModel: buildPrettyModel(data),
		systemStatusName: status || 'Unknown',
		capacityRemaining: clampPct(capacity),
		saltPct: salt !== null && maxSalt > 0 ? clampPct((salt / maxSalt) * 100) : null,
		lastRegenDate: cleanDate(data.lastRegenDate),
		regenTime: cleanDate(data.regenTime),
		vacationMode: toBool(data.isVacationMode),
		waterDaily: toGallons(data.dailyWaterUse),
		water28Day: toGallons(data.water28Day),
		waterSinceRegen: toGallons(data.flowSinceLastRegen),
		waterLifetime: toGallons(data.lifeTimeFlow),
		asOf: cleanDate(data.asOf),
		firmware: cleanText(data.firmwareVersion),
		dealerName: cleanText(data.dealer?.name),
		dealerPhone: cleanText(data.dealer?.phone),
		dealerEmail: cleanText(data.dealer?.email, 254),
	};
}

//
// ### 🧩 RainSoft API client: login, discovery, polling
// Centralizes all network I/O with remind.rainsoft.com
//
class RainsoftApi {
	constructor(log, options = {}) {
		this.log = log;
		this.client = axios.create({
			baseURL: options.baseURL || DEFAULT_BASE_URL,
			// without this a stalled request blocks the poll loop forever
			timeout: options.timeoutMs || DEFAULT_TIMEOUT_MS,
			// never carry the password or token to another address
			maxRedirects: 0,
			maxContentLength: MAX_RESPONSE_BYTES,
			headers: {
				'Accept': 'application/json',
				'Origin': 'ionic://localhost',
				'User-Agent': 'RainSoftRemind/Homebridge',
			},
			// we handle non-200s manually
			validateStatus: () => true
		});
	}

	//
	// ### 🧩 login: Exchange email/password for auth token
	// Returns authentication_token (string) or null on failure
	//
	async login(email, password) {
		try {
			const body = new URLSearchParams({ email, password }).toString();

			const res = await this.client.post('/login', body, {
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
				},
			});

			if (res.status !== 200) {
				const reason = cleanText(res.data?.errors, 200);
				this.log.warn(`[rainsoft-remind] login failed: HTTP ${res.status}${reason ? ` (${reason})` : ''}`);
				return null;
			}

			if (typeof res.data?.authentication_token === 'string' && res.data.authentication_token) {
				return res.data.authentication_token;
			} else {
				this.log.warn('[rainsoft-remind] login response missing authentication_token');
				return null;
			}
		} catch (err) {
			logAxiosError(this.log, 'login exception', err);
			return null;
		}
	}

	authHeaders(token) {
		return { 'X-Remind-Auth-Token': token };
	}

	//
	// ### 🧩 fetchLocations: /customer (account id), then /locations/{customerId}
	// Returns the array of locations with their devices, or null on failure
	//
	async fetchLocations(token) {
		try {
			const headers = this.authHeaders(token);

			const customerResp = await this.client.get('/customer', { headers });
			const customerId = customerResp.data?.id;
			if (customerResp.status !== 200 || !isValidId(customerId)) {
				this.log.warn(`[rainsoft-remind] /customer failed: HTTP ${customerResp.status}`);
				return null;
			}

			const locResp = await this.client.get(`/locations/${customerId}`, { headers });
			if (locResp.status !== 200 || !Array.isArray(locResp.data?.locationListData)) {
				this.log.warn(`[rainsoft-remind] /locations failed: HTTP ${locResp.status}`);
				return null;
			}
			return locResp.data.locationListData;
		} catch (err) {
			logAxiosError(this.log, 'account lookup failed', err);
			return null;
		}
	}

	//
	// ### 🧩 discoverAccount: first-time setup from email + password
	// Uses the first device found in any location. Returns null on failure.
	//
	async discoverAccount(email, password) {
		const authToken = await this.login(email, password);
		if (!authToken) return null;

		const locations = await this.fetchLocations(authToken);
		if (!locations) return null;

		const device = locations.flatMap((loc) => loc?.devices || []).find((d) => isValidId(d?.id));
		if (!device) {
			this.log.warn(`[rainsoft-remind] no devices found on this account (${locations.length} location(s))`);
			return null;
		}

		return {
			authToken,
			deviceId: device.id,
			deviceName: cleanText(device.name) || cleanText(device.model) || 'RainSoft',
			prettyModel: buildPrettyModel(device),
			serialNumber: cleanText(device.serialNumber) || String(device.id),
		};
	}

	//
	// ### 🧩 forceUpdate: tells RainSoft cloud "ask the unit for fresh data"
	// Returns true on 200, false otherwise.
	//
	async forceUpdate(token) {
		try {
			const resp = await this.client.get('/forceupdate', { headers: this.authHeaders(token) });
			if (resp.status !== 200) {
				this.log.warn(`[rainsoft-remind] forceUpdate failed: HTTP ${resp.status}`);
				return false;
			}
			return true;
		} catch (err) {
			logAxiosError(this.log, 'forceUpdate failed', err);
			return false;
		}
	}

	//
	// ### 🧩 getDeviceStatus: call /device/:id with the current token
	// Returns { status, data }; status 0 means no HTTP response.
	//
	async getDeviceStatus(token, deviceId) {
		try {
			this.log.debug(`[rainsoft-remind][HTTP] GET /device/${deviceId}`);
			const resp = await this.client.get(`/device/${deviceId}`, { headers: this.authHeaders(token) });
			this.log.debug(`[rainsoft-remind][HTTP] /device/${deviceId} -> HTTP ${resp.status}`);
			return { status: resp.status, data: resp.data || null };
		} catch (err) {
			logAxiosError(this.log, `GET /device/${deviceId} failed`, err);
			return { status: 0, data: null };
		}
	}

	//
	// ### 🧩 setVacationMode: change the setting on the softener
	// Undocumented endpoint, as used by the RainSoft Remind app. True only if accepted.
	//
	async setVacationMode(ctx, on) {
		if (!isValidId(ctx.deviceId)) {
			this.log.warn('[rainsoft-remind] no valid deviceId; cannot change vacation mode');
			return false;
		}
		const canLogin = Boolean(ctx.email && ctx.password);
		let freshToken = false;
		const login = async () => {
			ctx.authToken = await this.login(ctx.email, ctx.password);
			freshToken = true;
		};
		const send = () => this.client.post(
			`/device/${ctx.deviceId}/setting_changes`,
			new URLSearchParams({
				settingChanges: JSON.stringify([{ vacation_mode: on ? '1' : '0', set_at: new Date().toISOString() }]),
			}).toString(),
			{ headers: { ...this.authHeaders(ctx.authToken), 'Content-Type': 'application/x-www-form-urlencoded' } },
		);

		try {
			if (!ctx.authToken && canLogin) await login();
			if (!ctx.authToken) return false;

			let resp = await send();
			if (isAuthFailure(resp.status) && canLogin && !freshToken) {
				await login();
				if (!ctx.authToken) return false;
				resp = await send();
			}
			if (resp.status >= 200 && resp.status < 300) return true;
			this.log.warn(`[rainsoft-remind] vacation mode change rejected: HTTP ${resp.status}`);
			return false;
		} catch (err) {
			logAxiosError(this.log, 'vacation mode change failed', err);
			return false;
		}
	}

	//
	// ### 🧩 fetchDeviceSnapshot: pull latest cloud view of the softener
	//
	// ctx: { email, password, deviceId, authToken, forceUpdate }; authToken is updated in place.
	//      Holds credentials: keep it in memory only.
	// opts.force: if true (and ctx.forceUpdate) call forceUpdate() before reading status
	//
	async fetchDeviceSnapshot(ctx, opts = {}) {
		if (!isValidId(ctx.deviceId)) {
			this.log.warn('[rainsoft-remind] deviceId is not valid; cannot read device');
			return null;
		}
		const canLogin = Boolean(ctx.email && ctx.password);
		let freshToken = false;

		if (!ctx.authToken && canLogin) {
			ctx.authToken = await this.login(ctx.email, ctx.password);
			freshToken = true;
		}
		if (!ctx.authToken) {
			this.log.warn('[rainsoft-remind] no auth token available; cannot read device');
			return null;
		}

		if (opts.force === true && ctx.forceUpdate) {
			await this.forceUpdate(ctx.authToken);
		}

		let resp = await this.getDeviceStatus(ctx.authToken, ctx.deviceId);

		// Stale token: log in again and retry once
		if (isAuthFailure(resp.status) && canLogin && !freshToken) {
			this.log.debug(`[rainsoft-remind] /device returned HTTP ${resp.status}; logging in again`);
			ctx.authToken = await this.login(ctx.email, ctx.password);
			if (!ctx.authToken) return null;
			resp = await this.getDeviceStatus(ctx.authToken, ctx.deviceId);
		}

		if (resp.status === 200) {
			const snap = normalizeDevice(resp.data, ctx.deviceId);
			if (snap) return snap;
			// Field names only: values may be private
			const fields = resp.data && typeof resp.data === 'object' ? Object.keys(resp.data).join(', ') : typeof resp.data;
			this.log.warn(`[rainsoft-remind] /device response not recognized (fields: ${cleanText(fields, 300) || 'none'})`);
		} else if (resp.status !== 0) {
			this.log.warn(`[rainsoft-remind] /device failed: HTTP ${resp.status}`);
		}

		// The /locations listing carries the same readings, so use it if /device is unusable
		const locations = await this.fetchLocations(ctx.authToken);
		const device = (locations || [])
			.flatMap((loc) => loc?.devices || [])
			.find((d) => String(d?.id) === String(ctx.deviceId));
		const snap = normalizeDevice(device, ctx.deviceId);
		if (snap) {
			this.log.info('[rainsoft-remind] using readings from /locations instead of /device');
		} else {
			// Do not keep a token that may be the problem
			if (canLogin) ctx.authToken = undefined;
		}
		return snap;
	}
}

module.exports = RainsoftApi;
