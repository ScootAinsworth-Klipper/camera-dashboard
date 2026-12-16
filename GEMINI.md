# Camera-Dashboard

Local Node.js + WebSocket (`ws`) + `go2rtc` camera aggregation server for Nest / Google Home & local cameras.

## Key Files & Runtime
- **Server:** `server.js` (HTTP / SSE / WebSocket / MJPEG server on port `8090`, bridging Google Home web views via Chrome DevTools Protocol port `9222`)
- **Frontend:** `index.html`, `manifest.json`, `icon.svg`, `sortable.min.js`
- **Launchers & Tools:** `Start-Camera-Dashboard.bat` (runs `node server.js` on `http://localhost:8090`), `run.sh`, `check-upstream.js`, `go2rtc.exe`
- **Companion TV Client:** `C:\Gemini\Camera-Dashboard-TV-App` (`http://192.168.1.82:8090`)

## Notes
- Run `node server.js` from `C:\Gemini\Camera-Dashboard` to start locally on port `8090`.
- Root `C:\Gemini` contains several one-off Playwright/JS diagnostic scripts (`check_cam1.js`, `click_cam0.js`, `tv_*.png`) from prior TV/CDP debugging.
