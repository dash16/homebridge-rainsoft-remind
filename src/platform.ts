// src/platform.ts
import {
	API,
	DynamicPlatformPlugin,
	Logger,
	PlatformAccessory,
	PlatformConfig,
	Service,
	Characteristic,
} from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { RainsoftRemindAccessory } from './platformAccessory';

const identityStore = require('../lib/identityStore.js');
const RainsoftApi = require('../lib/rainsoftApi.js');

const DEFAULT_POLL_SECONDS = 1800; // matches config.schema.json
const MIN_POLL_SECONDS = 60;
const VACATION_RECHECK_SECONDS = 30;
const RETRY_SECONDS = 300; // after a failed poll, don't wait out a long interval

export class RainsoftRemindPlatform implements DynamicPlatformPlugin {
	// Expose HAP classes as getters so we don't access this.api before it's ready
	public get Service() {
		return this.api.hap.Service;
	}
	public get Characteristic() {
		return this.api.hap.Characteristic;
	}
	private ensuredOnce = false;
	private pollTimer: NodeJS.Timeout | null = null;
	private recheckTimer: NodeJS.Timeout | null = null;
	private vacationQueue: Promise<unknown> = Promise.resolve();
	private pollSeconds = DEFAULT_POLL_SECONDS;

	public readonly accessories: PlatformAccessory[] = [];
	private activeAccessory: RainsoftRemindAccessory | null = null;

	private readonly apiClient: any;

	// Credentials and token stay in memory. Never put them in accessory.context:
	// Homebridge writes that to disk in cachedAccessories.
	private readonly session: any;

	private isConfigured(): boolean {

		if (this.config.email && this.config.password) {
			return true;
		}
	
		if (this.config.authToken && this.config.deviceId) {
			return true;
		}
	
		try {
			const id = identityStore.load(this.api.user.storagePath());
			if (id?.deviceId) {
				return true;
			}
		} catch {

		}
	
		return false;
	}

	constructor(
		public readonly log: Logger,
		public readonly config: PlatformConfig,
		public readonly api: API,
	) {
		this.apiClient = new RainsoftApi(this.log);
		this.session = this.buildContextFromConfig();
		const configuredPoll = Number((this.config as any)?.pollSeconds);
		this.pollSeconds = configuredPoll > 0
			? Math.max(MIN_POLL_SECONDS, configuredPoll)
			: DEFAULT_POLL_SECONDS;

		this.api.on('didFinishLaunching', async () => {
		
			if (!this.isConfigured()) {
				this.log.warn(
					'[rainsoft-remind] Plugin not configured. ' +
					'Add email/password or authToken/deviceId (or have an identity.json with deviceId) to begin polling.',
				);
				return;
			}
		
			try {
				await this.ensureAccessory();
				this.startPolling();
			} catch (err) {
				this.log.error('[rainsoft-remind] Startup error:', String(err));
			}
		});
		
		// IPC endpoint for UI "force refresh" (used by Dealer Details refresh button)
		const apiWithOnRequest = this.api as unknown as {
			onRequest?: (path: string, handler: (body: unknown, callback: (response: unknown) => void) => void) => void;
		};
		
		apiWithOnRequest.onRequest?.('/rainsoft/force-refresh', async (_body: unknown, callback: (response: unknown) => void) => {
			try {
				// One-shot forced refresh from RainSoft cloud
				await this.refreshFromCloud(true);
		
				const storagePath = this.api.user.storagePath();
				const identity = identityStore.load(storagePath) || {};
				const status = identityStore.loadStatus(storagePath) || {};
		
				callback({
					ok: true,
					dealerName: identity.dealerName ?? null,
					dealerPhone: identity.dealerPhone ?? null,
					dealerEmail: identity.dealerEmail ?? null,
					lastRegenDate: status.lastRegenDate ?? null,
					asOf: status.asOf ?? null,
				});
			} catch (err) {
				this.log.error('[rainsoft-remind] force-refresh IPC failed:', String(err));
				callback({
					ok: false,
					error: String(err),
				});
			}
		});
		
		this.api.on('shutdown', () => this.stopPolling());
	}

	configureAccessory(accessory: PlatformAccessory) {
		// HB is restoring a previously registered accessory
		this.log.info('[rainsoft-remind] restoring cached accessory:', accessory.displayName);
		// Versions before 0.5.1 saved the email, password and token here
		accessory.context = {};
		this.accessories.push(accessory);
		this.activeAccessory = new RainsoftRemindAccessory(this, accessory);
	}

	// --- ensure we have exactly one accessory
	private async ensureAccessory() {
		if (this.ensuredOnce) return;
		this.ensuredOnce = true;

		if (this.accessories.length > 0) {
			// Use first cached accessory
			const accessory = this.accessories[0];
			// Save now so credentials cleared in configureAccessory() leave the disk immediately
			this.api.updatePlatformAccessories(this.accessories);
			this.activeAccessory = new RainsoftRemindAccessory(this, accessory);
			this.log.info('[rainsoft-remind] using cached accessory');
			return;
		}

		// No cached accessory → register new if we have a deviceId or will learn one later
		const name = (this.config as any)?.name || 'RainSoft System';
		const deviceIdForUuid = this.getConfiguredDeviceId() || 'pending-device';
		const uuid = this.api.hap.uuid.generate(String(deviceIdForUuid));

		const accessory = new this.api.platformAccessory(name, uuid);

		this.activeAccessory = new RainsoftRemindAccessory(this, accessory);
		this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);

		this.log.info('[rainsoft-remind] registered accessory:', name);
	}
	
	// --- first-run identity bootstrap (writes deviceId/serial/model/firmware/dealer to disk)
	private async ensureIdentity() {
		const storagePath = this.api.user.storagePath();
		const ctx = this.session;
		const store = identityStore.load(storagePath);
	
		// If we already have a deviceId on disk, propagate it and refresh info
		if (store.deviceId) {
			ctx.deviceId = ctx.deviceId ?? store.deviceId;
			this.log.info('[rainsoft-remind] using stored deviceId:', store.deviceId);
			this.activeAccessory?.refreshAccessoryInfoFromStore?.();
			return;
		}
	
		// Otherwise, discover account and seed identity on disk
		if (!ctx.email || !ctx.password) {
			this.log.warn('[rainsoft-remind] missing email/password; cannot discover deviceId yet');
			return;
		}
	
		try {
			const acct = await this.apiClient.discoverAccount(ctx.email, ctx.password);
			if (!acct?.deviceId) {
				this.log.warn('[rainsoft-remind] discovery returned no deviceId');
				return;
			}
			identityStore.merge(storagePath, {
				deviceId: acct.deviceId,
				name: acct.deviceName ?? undefined,
				model: acct.prettyModel ?? undefined,
				serial: acct.serialNumber ?? undefined,
				firmware: (acct.firmwareVersion ?? acct.firmware) ?? undefined,
				dealerName: acct.dealerName ?? undefined,
				dealerPhone: acct.dealerPhone ?? undefined,
				dealerEmail: acct.dealerEmail ?? undefined,
			});
			ctx.deviceId = acct.deviceId;
			ctx.authToken = acct.authToken; // reuse the login we just did
			this.log.info('[rainsoft-remind] discovered deviceId:', acct.deviceId);
			this.activeAccessory?.refreshAccessoryInfoFromStore?.();
		} catch (e) {
			this.log.error('[rainsoft-remind] ensureIdentity error:', String(e));
		}
	}
	
	// --- poll loop
	private startPolling() {
		this.stopPolling();
		const run = async () => {
			let ok = false;
			try {
				ok = await this.pollOnce();
			} catch (err) {
				this.log.error('[rainsoft-remind] poll failed:', String(err));
			}
			const delay = ok ? this.pollSeconds : Math.min(this.pollSeconds, RETRY_SECONDS);
			if (!ok) this.log.warn(`[rainsoft-remind] no data this time; retrying in ${delay}s`);
			this.pollTimer = setTimeout(run, delay * 1000);
		};
		run();
	}
	private stopPolling() {
		if (this.pollTimer) clearTimeout(this.pollTimer);
		this.pollTimer = null;
		if (this.recheckTimer) clearTimeout(this.recheckTimer);
		this.recheckTimer = null;
	}

	// --- vacation switch: send one change at a time so quick toggles arrive in order
	public setVacationMode(on: boolean): Promise<boolean> {
		const change = this.vacationQueue.then(async () => {
			const ok: boolean = await this.apiClient.setVacationMode(this.session, on);
			if (ok) this.log.info(`[rainsoft-remind] vacation mode ${on ? 'on' : 'off'} requested`);

			// Read back the real state, also after a failure such as a timeout
			if (this.recheckTimer) clearTimeout(this.recheckTimer);
			this.recheckTimer = setTimeout(() => {
				this.refreshFromCloud(false)
					.catch((err) => this.log.warn('[rainsoft-remind] vacation mode check failed:', String(err)));
			}, VACATION_RECHECK_SECONDS * 1000);
			return ok;
		});
		this.vacationQueue = change.catch(() => undefined);
		return change;
	}

	// --- core refresh: shared by poll loop and UI "force refresh"
	private async refreshFromCloud(force: boolean): Promise<boolean> {
		const wrapped = this.activeAccessory;
		if (!wrapped) {
			return false;
		}
	
		const ctx = this.session;
		const storagePath = this.api.user.storagePath();
		const store = identityStore.load(storagePath);
	
		// Ensure we have a deviceId
		ctx.deviceId = ctx.deviceId ?? store.deviceId;
		if (!ctx.deviceId) {
			this.log.warn('[rainsoft-remind] no deviceId yet; cannot read device');
			return false;
		}
	
		// For a forced refresh, make sure the context allows forceUpdate
		if (force) {
			ctx.forceUpdate = true;
		}
	
		// Fetch normalized live snapshot (salt %, capacity %, status)
		const snap = await this.apiClient.fetchDeviceSnapshot(ctx, { force });
		if (!snap) {
			return false;
		}
	
		// Persist identity details
		identityStore.merge(storagePath, {
			name: snap.displayName ?? undefined,
			model: snap.prettyModel ?? undefined,
			serial: snap.serialNumber ?? undefined,
			firmware: snap.firmware ?? undefined,
			dealerName: snap.dealerName ?? undefined,
			dealerPhone: snap.dealerPhone ?? undefined,
			dealerEmail: snap.dealerEmail ?? undefined,
		});
	
		// Persist dynamic status
		identityStore.mergeStatus(storagePath, {
			lastRegenDate: snap.lastRegenDate || null,
			nextRegenTime: snap.regenTime || null,
			asOf: snap.asOf || new Date().toISOString(),
			waterDaily: snap.waterDaily,
			water28Day: snap.water28Day,
			waterSinceRegen: snap.waterSinceRegen,
			waterLifetime: snap.waterLifetime,
		});
	
		// Update accessory state
		await wrapped.updateFromSnapshot(snap);

		const pct = (n: number | null) => (n === null ? 'unknown' : `${Math.round(n)}%`);
		this.log.info(
			`[rainsoft-remind] updated ${snap.prettyModel}: status ${snap.systemStatusName}, ` +
			`salt ${pct(snap.saltPct)}, capacity ${pct(snap.capacityRemaining)}${snap.vacationMode ? ', vacation mode on' : ''}`,
		);
		return true;
	}

	// Single poll tick. Discovery runs here so a failure at startup is retried.
	private async pollOnce(): Promise<boolean> {
		if (!this.session.deviceId) {
			await this.ensureIdentity();
		}
		return this.refreshFromCloud(false);
	}
	
	// ### 🧩 Config → context: normalize user config into what the API expects
	private buildContextFromConfig(): any {
		return {
			email: (this.config as any)?.email || undefined,
			password: (this.config as any)?.password || undefined,
			deviceId: (this.config as any)?.deviceId || (this.config as any)?.deviceID || undefined,
			authToken: (this.config as any)?.authToken || undefined,
			forceUpdate: (this.config as any)?.forceUpdate === true,
		};
	}

	private getConfiguredDeviceId(): string | undefined {
		const cfg = this.buildContextFromConfig();
		return cfg.deviceId ? String(cfg.deviceId) : undefined;
	}
}
