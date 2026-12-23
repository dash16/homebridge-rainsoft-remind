<p align="center">
  <img src="./homebridge-ui/public/icon.png" width="256" alt="homebridge-rainsoft-remind icon">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-rainsoft-remind"><img src="https://img.shields.io/npm/v/homebridge-rainsoft-remind.svg?color=cb3837&logo=npm" alt="npm version"></a>
  <a href="https://github.com/dash16/homebridge-rainsoft-remind/stargazers"><img src="https://img.shields.io/github/stars/dash16/homebridge-rainsoft-remind.svg?style=flat&color=ffcc00" alt="GitHub stars"></a>
  <a href="https://github.com/dash16/homebridge-rainsoft-remind/issues"><img src="https://img.shields.io/github/issues/dash16/homebridge-rainsoft-remind.svg?color=yellow" alt="GitHub issues"></a>
  <a href="https://github.com/dash16/homebridge-rainsoft-remind/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="License"></a>
  <a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img src="https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=flat" alt="verified by homebridge"></a>
</p>

<h1 align="center">homebridge-rainsoft-remind</h1>
<p align="center"> 🌧️ A Homebridge plugin for monitoring your RainSoft system in HomeKit. </p>

## Features
- Automatic login to RainSoft Remind cloud
- Auto-discovery of your softener system
- HomeKit integration for easy monitoring
	- Reports **salt level** as a Battery Level sensor  
	- Reports **system status** (normal / needs attention) as a Contact Sensor  
	- Reports **remaining capacity until regeneration** as Filter Life (or a Light Sensor)  
- Configurable polling interval and “force update” option

## Requirements

- **Node.js:** v20, v22, v24, or v26
- **Homebridge:** v1.8.0 or newer (including 2.0)
- **Platform type:** Dynamic platform plugin (single accessory representing your RainSoft system)

v0.6.0 was tested on Node.js v26 with Homebridge v2.6.

## Installation
1. **Install via Homebridge UI:**
   - Search for `homebridge-rainsoft-remind` in the Homebridge Plugin Library.
   - Click **Install**.

2. **Or install manually:**
   
```bash
sudo npm install -g homebridge-rainsoft-remind
```
## 🧠 How It Works

The plugin securely authenticates to the RainSoft Remind API, discovers your device, and exposes its key metrics to HomeKit. It refreshes these metrics automatically on a schedule you control.

### How to Obtain Your Device ID and Auth Token (Manual configuration)

> ⚠️ Some values come from your **RainSoft Remind** mobile app but are not required for the plugin to connect.  This is optional if you don't feel comfortable storing your username and password in the config files.
> You only need to collect them once. Keep them private.

#### Using a Network Proxy (Charles Proxy or similar)
1. Install **Charles Proxy** (macOS) or **HTTP Toolkit** (Windows/Linux).
2. Enable HTTPS proxying and connect your phone or tablet to the same Wi-Fi network.
3. Open the **RainSoft Remind** app and refresh the *System Info* screen.
4. In Charles, look for a request like:
   `https://remind.rainsoft.com/api/remindapp/v2/device/123456`
   - The `123456` part of that URL is your **Device ID**.
5. In that same request, look under **Headers** for:
   `X-Remind-Auth-Token: abcd1234-example-token-5678`
   - That long string is your **Auth Token**.
6. Add them to the plugin's block in the Homebridge **JSON config** (they are not on the settings page) as `"deviceId"` and `"authToken"`. The plugin cannot renew an expired token without your email and password.

### Security Notes
⚠️ **This plugin is unofficial and not affiliated with RainSoft.**

- Your email and password are stored in Homebridge's `config.json`. The login token is kept in memory only (unless you put one in `config.json` yourself).
- Credentials are sent only to `remind.rainsoft.com` over HTTPS. Redirects are not followed.
- Versions before 0.5.1 also saved the email, password and token in `accessories/cachedAccessories*`. The file is cleaned when 0.5.1 first starts, and Homebridge's `.bak` copy at the restart after that. **Older Homebridge backups still contain them.**
- Do **not** share screenshots of your Homebridge config screen publicly.

## Configuration

After installing, open the plugin’s Settings page in Homebridge UI.

| Field                | Description                                 |
| -------------------- | ------------------------------------------- |
| **Name**             | How it appears in Home                      |
| **Email**    		   | Username used in RainSoft Remind to log in  |
| **Password**    	   | Password used in RainSoft Remind to log in  |
| **Polling Interval** | How often to refresh (default 1800 s)       |
| **Show Remaining Capacity As** | Filter life (default), light sensor, or hidden |
| **Vacation Mode switch** | Adds a switch that changes vacation mode on the softener (default off) |

The settings page also shows water use (daily, 28 days, since last regeneration, lifetime) if your system reports it. HomeKit has no sensor type for it.


1. In Homebridge UI:

   * Go to **Plugins → homebridge-rainsoft-remind → Settings**
   * Enter:

     * RainSoft Email
     * RainSoft Password

2. Save and restart Homebridge.

What this does:

* The plugin will log in to the RainSoft Remind API using axios.
* It will request your device / location info (model, serial, etc.).
* Those details are then used to expose your softener to HomeKit.

Security note:

* Your RainSoft email + password are stored in `config.json` the same way other Homebridge plugins store credentials.
* We do NOT send your credentials anywhere except directly to the RainSoft Remind API.
* We do NOT expose your credentials to HomeKit.

---

### What gets created in HomeKit?

* Contact sensor - Off when the system is working normally.  Will flip on when the system has an alert or needs your attention, such as low salt levels or active regeneration.
* Occupancy sensor - When RainSoft system is actively regenerating, shows occupancy.
* Battery - Shows remaining salt in tank.
* Filter Life - Shows capacity remaining before regeneration of the resin. Can be changed to a Light Sensor (1 lux = 1%) or hidden in the plugin settings.

---

### Troubleshooting / FAQ

🧰 Troubleshooting

* “login failed” → Verify your RainSoft Remind username/password by logging in at remind.rainsoft.com
* No device found → Ensure your controller is connected to Wi-Fi and visible in the Remind mobile app.
* Requests time out after 20 seconds, and a failed poll is retried within 5 minutes.
* Each successful poll logs a line such as `updated EC5-75-CV: status Normal, salt 80%, capacity 77%`. If you see that but nothing in the Home app, check pairing: a plugin running as a **child bridge** has its own QR code and must be added to Home separately.

Run Homebridge in debug mode to see polling logs:
```bash
homebridge -D
```

## 📦 Version History

* v0.6.0 - Optional Vacation Mode switch; water use on the settings page.
* v0.5.1 - Security fixes for stored credentials, redirects and API values.
* v0.5.0 - Capacity is shown as Filter Life instead of a Humidity Sensor.
* v0.4.10 - Node.js 26 support, request timeouts, discovery retries, clearer logging.
* v0.4.1 - v0.4.5 - Stability passes, fixed bugs introduced by plugin rewrite.
* v0.4.0 - Plugin rewrite using [Homebridge plugin template](https://github.com/homebridge/homebridge-plugin-template)
* v0.3.0 “Autodiscovery” – Full automatic login and device discovery (no Charles Proxy needed)
* v0.2.x – Manual device ID & token workflow
* v0.1.x – Initial proof-of-concept releases

## License

MIT © 2025 Dustin Newell