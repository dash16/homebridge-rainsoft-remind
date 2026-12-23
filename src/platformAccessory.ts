// src/platformAccessory.ts
import { Service, PlatformAccessory, CharacteristicValue } from 'homebridge';
import { RainsoftRemindPlatform } from './platform';
const identityStore = require('../lib/identityStore.js');

function formatLocal(dt?: string | number | Date): string {
	if (!dt) return '—';
	try {
		const d = typeof dt === 'string' || typeof dt === 'number' ? new Date(dt) : dt;
		return new Intl.DateTimeFormat(undefined, {
			year: 'numeric', month: 'short', day: '2-digit',
			hour: '2-digit', minute: '2-digit',
		}).format(d);
	} catch {
		return '—';
	}
}

function buildFirmwareRevisionString(lastRegen?: string | number | Date): string {
	const last = formatLocal(lastRegen);
	return `Last Regen: ${last}`;
}

// How long to trust a requested vacation change while RainSoft still reports the old state
const VACATION_PENDING_MS = 15 * 60 * 1000;

export class RainsoftRemindAccessory {
	private statusService: Service;
	private batteryService: Service;
	private capacityService: Service | undefined;
	private regenService: Service;
	private vacationService: Service | undefined;
	private vacationPending: { on: boolean; until: number } | null = null;
	
	constructor(
		private readonly platform: RainsoftRemindPlatform,
		public readonly accessory: PlatformAccessory,
	) {
		// Core services 
		const HAP = this.platform.api.hap;
		
		this.statusService =
			this.accessory.getServiceById(HAP.Service.ContactSensor, 'status') ??
			this.accessory.addService(
				HAP.Service.ContactSensor,
				this.accessory.displayName + ' Status',
				'status',
			);
		
		const ServiceCtor = HAP.Service as any;
		const BatteryService =
		  ServiceCtor.BatteryService ??
		  ServiceCtor.Battery ??
		  ServiceCtor['BatteryService'] ??
		  ServiceCtor['Battery'];
		
		this.batteryService =
		  this.accessory.getService(BatteryService) ??
		  this.accessory.addService(BatteryService);
		  		
		this.capacityService = this.setupCapacityService();
		this.vacationService = this.setupVacationService();

		this.regenService =
			this.accessory.getServiceById(HAP.Service.OccupancySensor, 'regen') ??
			this.accessory.addService(HAP.Service.OccupancySensor, 'Regeneration', 'regen');
		
		this.regenService.setCharacteristic(this.platform.Characteristic.Name, 'Regeneration');
		
		// ### 🧩 Friendly Service Names: ensure Home shows the right labels
		(() => {
			const { Characteristic } = this.platform;
		
			// Pull a device/model label if we have identity; fall back to the accessory's current name
			let deviceLabel = this.accessory.displayName;
			try {
				const id = identityStore.load(this.platform.api.user.storagePath());
				// Prefer model (e.g., "EC5"), else use the configured accessory name
				deviceLabel = (id?.model && String(id.model).trim()) || deviceLabel;
			} catch (_) {
				/* no-op: keep fallback */
			}
		
			// Intended names
			const capacityName = 'Capacity Remaining';
			const regenName = 'Regenerating'; // or 'Regeneration' if you prefer
			const statusName = `${deviceLabel} Status`;
		
			// Apply names to each service we expose
			const setName = (svc: Service | undefined, name: string) => {
				if (!svc) return;
				// Standard Name characteristic
				svc.setCharacteristic(Characteristic.Name, name);
				if (Characteristic.ConfiguredName && svc.testCharacteristic?.(Characteristic.ConfiguredName)) {
					svc.setCharacteristic(Characteristic.ConfiguredName, name);
				}
			};
		
			setName(this.capacityService, capacityName);
			setName(this.regenService, regenName);       // (OccupancySensor)
			setName(this.statusService, statusName);     // (Switch)
			setName(this.vacationService, 'Vacation Mode');
		})();
		
		// Accessory Information from discovery-time identity
		this.refreshAccessoryInfoFromStore();
	}

	// ### 🧩 Capacity: shown as filter life (default), a light sensor, or not at all.
	// Not a HumiditySensor: Home averages those into the room and house humidity.
	private setupCapacityService(): Service | undefined {
		const { FilterMaintenance, LightSensor, HumiditySensor } = this.platform.Service;
		const mode = this.platform.config.capacityDisplay ?? 'filter';
		const wanted = mode === 'none' ? undefined : mode === 'light' ? LightSensor : FilterMaintenance;

		// Drop whatever an earlier version or setting left on the cached accessory
		for (const type of [HumiditySensor, FilterMaintenance, LightSensor]) {
			const old = type === wanted ? undefined : this.accessory.getService(type);
			if (old) this.accessory.removeService(old);
		}
		if (!wanted) return undefined;
		return this.accessory.getService(wanted) ?? this.accessory.addService(wanted, 'Capacity Remaining');
	}

	// ### 🧩 Vacation mode: opt-in, because it changes a setting on the softener
	private setupVacationService(): Service | undefined {
		const { Switch } = this.platform.Service;
		const existing = this.accessory.getServiceById(Switch, 'vacation');
		if (this.platform.config.vacationSwitch !== true) {
			if (existing) this.accessory.removeService(existing);
			return undefined;
		}
		const service = existing ?? this.accessory.addService(Switch, 'Vacation Mode', 'vacation');
		service.getCharacteristic(this.platform.Characteristic.On)
			.onSet((value) => this.setVacation(value));
		return service;
	}

	private async setVacation(value: CharacteristicValue): Promise<void> {
		const on = value === true || value === 1;
		const { On } = this.platform.Characteristic;
		const previous = this.vacationService?.getCharacteristic(On).value ?? false;
		const ok = await this.platform.setVacationMode(on);
		if (!ok) {
			// Fail this change, then restore the previous state; otherwise Home
			// keeps showing "No Response" until the next poll
			setTimeout(() => this.vacationService?.updateCharacteristic(On, previous), 1000);
			const { HapStatusError, HAPStatus } = this.platform.api.hap;
			throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
		}
		this.vacationPending = { on, until: Date.now() + VACATION_PENDING_MS };
	}

	private updateVacation(reported: boolean | null): void {
		if (!this.vacationService) return;
		if (reported === null) {
			this.platform.log.warn('[rainsoft-remind] this system does not report vacation mode; the switch may be wrong');
			return;
		}
		const pending = this.vacationPending;
		if (pending && pending.on !== reported) {
			if (Date.now() < pending.until) return; // not applied yet; keep showing the request
			this.platform.log.warn(
				`[rainsoft-remind] vacation mode is still ${reported ? 'on' : 'off'}; the softener did not apply the change`,
			);
		}
		this.vacationPending = null;
		this.vacationService.updateCharacteristic(this.platform.Characteristic.On, reported);
	}

	private updateCapacity(pct: number): void {
		const { Characteristic, Service: Services } = this.platform;
		if (!this.capacityService) return;

		if (this.capacityService.UUID === Services.LightSensor.UUID) {
			// 1 lux = 1%; HomeKit's minimum light level is 0.0001
			this.capacityService.updateCharacteristic(Characteristic.CurrentAmbientLightLevel, Math.max(0.0001, pct));
			return;
		}
		// The softener regenerates by itself, so low capacity never means "change the filter"
		this.capacityService
			.updateCharacteristic(Characteristic.FilterChangeIndication, Characteristic.FilterChangeIndication.FILTER_OK)
			.updateCharacteristic(Characteristic.FilterLifeLevel, pct);
	}

	public refreshAccessoryInfoFromStore(): void {
		try {
			const storagePath = this.platform.api.user.storagePath();
			const id = identityStore.load(storagePath);
	
			const info =
				this.accessory.getService(this.platform.Service.AccessoryInformation) ??
				this.accessory.addService(this.platform.Service.AccessoryInformation);
	
			info
				.setCharacteristic(this.platform.Characteristic.Manufacturer, 'RainSoft')
				.setCharacteristic(this.platform.Characteristic.Model, id.model || 'RainSoft')
				.setCharacteristic(
					this.platform.Characteristic.SerialNumber,
					String(id.serial || id.deviceId || 'unknown')
				);
	
			// Only set firmware if we actually have one; avoids showing "unknown"
			if (id.firmware) {
				info.setCharacteristic(this.platform.Characteristic.FirmwareRevision, id.firmware);
			}
		} catch (e) {
			this.platform.log.warn('[rainsoft-remind] failed to refresh AccessoryInformation:', String(e));
		}
	}

	private isRegenerating(status: { systemStatusName?: string }): boolean {
		// "Regeneration", "Regenerating", ...
		return /regenerat/i.test(status.systemStatusName || '');
	}
	public async updateFromSnapshot(status: {
		displayName: string;
		serialNumber: string;
		prettyModel: string;
		systemStatusName: string;
		capacityRemaining: number | null; // 0–100, null = not reported
		saltPct: number | null;           // 0–100, null = not reported
		vacationMode: boolean | null;     // null = not reported
	}): Promise<void> {
		// Optional: reflect server-side name changes
		if (status.displayName && this.accessory.displayName !== status.displayName) {
			this.accessory.displayName = status.displayName;
		}

		// Accessory Information (live refinements)
		const info =
			this.accessory.getService(this.platform.Service.AccessoryInformation) ??
			this.accessory.addService(this.platform.Service.AccessoryInformation);

		info
			.setCharacteristic(this.platform.Characteristic.Model, status.prettyModel || 'RainSoft System')
			.setCharacteristic(this.platform.Characteristic.SerialNumber, status.serialNumber || 'unknown');
		// --- Display Regen + Dealer in AccessoryInformation -------------------
		const base = this.platform.api.user.storagePath();
		const id = identityStore.load(base);
		const st = identityStore.loadStatus(base);
		
		// Firmware (from identity) + last regen (from status.json)
		const fw = id.firmware && String(id.firmware).trim() ? String(id.firmware).trim() : null;
		
		// Pretty-print last regen using the helper
		const lastPretty = st?.lastRegenDate ? formatLocal(st.lastRegenDate) : '—';
		
		let fwRevision: string;
		if (fw) {
			// If we know the firmware, include it alongside last regen
			fwRevision = `${fw} • Last Regen ${lastPretty}`;
		} else {
			// If firmware is unknown, just show last regen cleanly
			fwRevision = `Last Regen: ${lastPretty}`;
		}
		
		info.setCharacteristic(
			this.platform.Characteristic.FirmwareRevision,
			fwRevision,
		);
		
		// Optional: show dealer name on HardwareRevision line
		if (id.dealerName) {
			info.setCharacteristic(this.platform.Characteristic.HardwareRevision, id.dealerName);
		}
		// ----------------------------------------------------------------------

		// ### 🧩 Map alert → ContactSensorState (OPEN = alert)
		const alertRaised = String(status.systemStatusName || '').toLowerCase() !== 'normal';
		const CS = this.platform.Characteristic.ContactSensorState;
		
		this.statusService
			.getCharacteristic(CS)
			.updateValue(alertRaised ? CS.CONTACT_NOT_DETECTED /* Open = alert */
			                         : CS.CONTACT_DETECTED     /* Closed = normal */);

		// Battery: salt %. Low if RainSoft says "Low Salt", or at 20% and below.
		const reportedLow = /low\s*salt|salt\s*low/i.test(status.systemStatusName || '');
		const { BatteryLevel, StatusLowBattery } = this.platform.Characteristic;
		let saltLow = reportedLow;
		if (typeof status.saltPct === 'number') {
			const pct = Math.max(0, Math.min(100, Math.round(status.saltPct)));
			saltLow = reportedLow || pct <= 20;
			this.batteryService.updateCharacteristic(BatteryLevel, pct);
		}
		if (reportedLow || typeof status.saltPct === 'number') {
			this.batteryService.updateCharacteristic(
				StatusLowBattery,
				saltLow ? StatusLowBattery.BATTERY_LEVEL_LOW : StatusLowBattery.BATTERY_LEVEL_NORMAL,
			);
		}

		// Capacity remaining %
		if (typeof status.capacityRemaining === 'number') {
			const cap = Math.max(0, Math.min(100, Math.round(status.capacityRemaining)));
			this.updateCapacity(cap);
		}
		this.updateVacation(status.vacationMode);

		// Update Regeneration occupancy state
		const regenActive = this.isRegenerating(status);
		this.regenService.updateCharacteristic(
			this.platform.Characteristic.OccupancyDetected,
			regenActive
				? this.platform.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
				: this.platform.Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED,
		);
	}
}
