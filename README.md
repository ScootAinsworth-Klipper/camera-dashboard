# Camera Dashboard (Android + Server)

Unified Google Home / onn. Camera Dashboard + SmartThings & Thermostat control app for Android tablets and Android TV.

## Install on Android (Obtainium or APK)

1. Download **`CameraDashboard-TV.apk`** from the [Latest Release](../../releases/latest) (or add `https://github.com/ScootAinsworth-Klipper/camera-dashboard` in **Obtainium**).
2. The APK connects to the dashboard server on your local network (`http://192.168.1.199:8091` by default — configurable in `android/src/com/gemini/cameradashboard/MainActivity.java`).

## Repository Layout

- `android/` — Minimal Android WebView app source (`MainActivity.java`, `AndroidManifest.xml`, `build.ps1`)
- `server/` — Node.js CDP bridge + SmartThings/Google Home dashboard backend (`server.js`, `index.html`, `start_dashboard.ps1`)

## Server Environment Variables

Set `GOOGLE_HOME_ID` (your `home.google.com/home/<ID>` structure ID) before starting `server.js` if you want to override the default placeholder.
