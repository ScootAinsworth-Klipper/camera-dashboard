const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

let WebSocketServer;
let WebSocket;
try {
  const wsPkg = require('ws');
  WebSocketServer = wsPkg.WebSocketServer;
  WebSocket = wsPkg.WebSocket || wsPkg;
} catch {
  const wsPkg = require(path.join(__dirname, 'node_modules', 'ws'));
  WebSocketServer = wsPkg.WebSocketServer;
  WebSocket = wsPkg.WebSocket || wsPkg;
}

const PORT = Number(process.env.PORT) || 8091;
const CDP_PORT = 9222;
let systemStats = null;
const systemHistory = [];
let prevCpuTimes = os.cpus().map((c) => ({ ...c.times }));

function getCpuPercent() {
  const cur = os.cpus();
  let idleDiff = 0;
  let totalDiff = 0;
  cur.forEach((c, i) => {
    const prev = prevCpuTimes[i] || c.times;
    const idle = c.times.idle - prev.idle;
    const total = (c.times.user - prev.user) + (c.times.nice - prev.nice) + (c.times.sys - prev.sys) + (c.times.irq - prev.irq) + idle;
    idleDiff += Math.max(0, idle);
    totalDiff += Math.max(0, total);
    prevCpuTimes[i] = { ...c.times };
  });
  return totalDiff > 0 ? Math.round((1 - idleDiff / totalDiff) * 100) : 0;
}

function getEdgeRamMb() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(0);
    execFile('tasklist', ['/FI', 'IMAGENAME eq msedge.exe', '/FO', 'CSV', '/NH'], { timeout: 3000 }, (err, stdout) => {
      if (err || !stdout) return resolve(0);
      let totalKb = 0;
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/"([\d,]+)\s*K"\s*$/i);
        if (m) totalKb += parseInt(m[1].replace(/,/g, ''), 10) || 0;
      }
      resolve(Math.round(totalKb / 1024));
    });
  });
}

async function sampleSystemStats() {
  const cpuPct = getCpuPercent();
  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMb = Math.round(os.freemem() / (1024 * 1024));
  const nodeMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const edgeMb = await getEdgeRamMb();
  const entry = { ts: Date.now(), cpuPct, totalMb, freeMb, usedMb: totalMb - freeMb, edgeMb, nodeMb };
  systemStats = entry;
  systemHistory.push(entry);
  if (systemHistory.length > 120) systemHistory.shift();
}
const HOME_ID = process.env.GOOGLE_HOME_ID || 'YOUR_HOME_ID';
const GRID_URL = `https://home.google.com/home/${HOME_ID}/cameras/grid`;
const HUB_MAX_URL = `https://home.google.com/home/${HOME_ID}/cameras/list/${process.env.HUB_MAX_ID || 'YOUR_HUB_MAX_ID'}`;
const DEVICES_URL = `https://home.google.com/home/${HOME_ID}/devices`;

const cameras = new Map();
const mjpegClients = new Map();
const sseClients = new Set();
const wsClients = new Set();
let focusedCameraId = null;

let cdpWs = null;
let gridSessionId = null;
let hubSessionId = null;
let devicesSessionId = null;
let cdpConnected = false;
let msgId = 1000;
const pendingCdpCalls = new Map();

function cdpCall(sessionId, method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!cdpWs || cdpWs.readyState !== 1 /* OPEN */ || !sessionId) {
      return reject(new Error('CDP not connected'));
    }
    const id = msgId++;
    pendingCdpCalls.set(id, { resolve, reject });
    try {
      cdpWs.send(JSON.stringify({ sessionId, id, method, params }));
    } catch (e) {
      pendingCdpCalls.delete(id);
      reject(e);
      return;
    }
    setTimeout(() => {
      if (pendingCdpCalls.has(id)) {
        pendingCdpCalls.delete(id);
        reject(new Error('CDP call timeout: ' + method));
      }
    }, 12000);
  });
}

function cdpSend(sessionId, method, params = {}) {
  if (!cdpWs || cdpWs.readyState !== 1 /* OPEN */ || !sessionId) return;
  cdpWs.send(JSON.stringify({ sessionId, id: msgId++, method, params }));
}

function totalActiveViewers() {
  let count = wsClients.size + sseClients.size;
  for (const set of mjpegClients.values()) count += set.size;
  return count;
}

function getFocusedCameraIds() {
  const ids = [];
  for (const ws of wsClients) {
    if (typeof ws.focusedId === 'number' && !ids.includes(ws.focusedId)) {
      ids.push(ws.focusedId);
    }
  }
  return ids;
}

function getStatusPayload() {
  const list = Array.from(cameras.values()).map((c) => ({
    id: c.id,
    name: c.name,
    status: c.status,
    width: c.width,
    height: c.height,
    fps: c.fps || 0,
    lastFrameAt: c.lastFrameAt || 0,
  }));
  return {
    type: 'status',
    cdpConnected,
    activeViewers: totalActiveViewers(),
    cameras: list,
  };
}

function broadcastStatus() {
  const payloadObj = getStatusPayload();
  const jsonStr = JSON.stringify(payloadObj);

  for (const ws of wsClients) {
    if (ws.readyState === 1 /* OPEN */) {
      try { ws.send(jsonStr); } catch {}
    }
  }

  if (sseClients.size > 0) {
    const sseMsg = `data: ${jsonStr}\n\n`;
    for (const res of sseClients) {
      try { res.write(sseMsg); } catch { sseClients.delete(res); }
    }
  }
}

function pushJpegFrame(camId, base64Jpeg, customMeta) {
  const buf = Buffer.from(base64Jpeg, 'base64');
  let cam = cameras.get(camId);
  if (!cam) {
    cam = {
      id: camId,
      name: customMeta?.name || `Camera ${camId + 1}`,
      status: 'live',
      width: customMeta?.width || 0,
      height: customMeta?.height || 0,
      fps: 0,
      lastFrameAt: 0,
      jpegBuffer: buf,
      _frameCount: 0,
      _lastFpsTick: Date.now(),
    };
    cameras.set(camId, cam);
  }
  if (customMeta) {
    if (customMeta.width) cam.width = customMeta.width;
    if (customMeta.height) cam.height = customMeta.height;
    if (customMeta.name) cam.name = customMeta.name;
  }
  cam.status = 'live';
  cam.jpegBuffer = buf;
  const now = Date.now();
  cam.lastFrameAt = now;
  cam._frameCount = (cam._frameCount || 0) + 1;
  if (now - (cam._lastFpsTick || now) >= 2000) {
    cam.fps = Math.round((cam._frameCount * 1000) / (now - cam._lastFpsTick));
    cam._frameCount = 0;
    cam._lastFpsTick = now;
  }

  if (wsClients.size > 0) {
    const packet = Buffer.allocUnsafe(1 + buf.length);
    packet[0] = camId;
    buf.copy(packet, 1);

    for (const ws of wsClients) {
      if (ws.readyState === 1 /* OPEN */) {
        if (ws.bufferedAmount > 64 * 1024) continue;
        try { ws.send(packet, { binary: true }); } catch {}
      }
    }
  }

  if (sseClients.size > 0) {
    const sseFrame = `event: frame\ndata: ${JSON.stringify({ id: camId, b64: base64Jpeg, fps: cam.fps || 0 })}\n\n`;
    for (const res of sseClients) {
      try { res.write(sseFrame); } catch { sseClients.delete(res); }
    }
  }

  const clients = mjpegClients.get(camId);
  if (clients && clients.size > 0) {
    const header = Buffer.from(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`
    );
    const footer = Buffer.from('\r\n');
    for (const res of clients) {
      try {
        res.write(header);
        res.write(buf);
        res.write(footer);
      } catch {
        clients.delete(res);
      }
    }
  }
}

let camIdleStopTimer = null;
let camEdgeStarting = false;
let camEdgeStartedAt = 0;

function ensureCameraEdgeRunning() {
  if (process.platform !== 'win32' || cdpConnected || cdpWs || camEdgeStarting) return;
  camEdgeStarting = true;
  camEdgeStartedAt = Date.now();
  const psCmd = `
    $running = Get-NetTCPConnection -LocalPort 9222 -State Listen -ErrorAction SilentlyContinue
    if (-not $running) {
      Start-Process -FilePath "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" -ArgumentList @(
        "--headless=new","--disable-gpu","--remote-debugging-port=9222","--remote-allow-origins=*",
        "--remote-debugging-address=0.0.0.0","--window-size=1280,1800","--mute-audio",
        "--disable-extensions","--disable-sync","--disable-background-networking",
        "--js-flags=--max-old-space-size=1024","--disk-cache-size=10485760",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows","--disable-renderer-backgrounding",
        "--user-data-dir=C:\\Camera-Dashboard\\edge-data","--no-first-run","--no-default-browser-check",
        "--autoplay-policy=no-user-gesture-required","${GRID_URL}"
      ) -WindowStyle Hidden
      Start-Sleep -Seconds 4
      Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*remote-debugging-port=9222*' -or $_.CommandLine -like '*\\edge-data"*' -or $_.CommandLine -like '*\\edge-data *' } | ForEach-Object {
        try { (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).PriorityClass = 'BelowNormal' } catch {}
      }
    }
  `;
  execFile('powershell', ['-NoProfile', '-Command', psCmd], { timeout: 15000 }, () => {
    camEdgeStarting = false;
    console.log('[Edge9222] Started on demand for active viewer');
    connectToChromeCdp();
  });
}

function stopCameraEdge() {
  if (process.platform !== 'win32') return;
  console.log('[Edge9222] No active viewers for 60s; stopping camera Edge to free CPU/RAM');
  try { if (cdpWs) cdpWs.close(); } catch {}
  cdpConnected = false;
  gridSessionId = null;
  hubSessionId = null;
  for (const cam of cameras.values()) { cam.status = 'offline'; cam.fps = 0; }
  broadcastStatus();
  const psCmd = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -notlike '*edge-data-devices*' -and $_.CommandLine -notlike '*9223*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  execFile('powershell', ['-NoProfile', '-Command', psCmd], { timeout: 10000 }, () => {});
}

function syncViewerConfigToPages() {
  const hasAnyViewer = totalActiveViewers() > 0;
  if (hasAnyViewer) {
    if (camIdleStopTimer) { clearTimeout(camIdleStopTimer); camIdleStopTimer = null; }
    ensureCameraEdgeRunning();
  } else if (!camIdleStopTimer && (cdpConnected || gridSessionId)) {
    camIdleStopTimer = setTimeout(() => {
      camIdleStopTimer = null;
      if (totalActiveViewers() === 0) stopCameraEdge();
    }, 60000);
  }
  const focusedCamIds = getFocusedCameraIds();
  const expr = `window.__camBridgeConfig = ${JSON.stringify({
    active: hasAnyViewer,
    focusedCamIds,
  })};`;
  if (gridSessionId) cdpSend(gridSessionId, 'Runtime.evaluate', { expression: expr });
  if (hubSessionId) cdpSend(hubSessionId, 'Runtime.evaluate', { expression: expr });
}

const PRE_INJECT_SCRIPT = `
(() => {
  if (window.__blobPatched) return;
  window.__blobPatched = true;

  // Prevent premature blob revocation under CPU load
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = function(url) {
    setTimeout(() => {
      try { origRevoke.call(URL, url); } catch {}
    }, 60000);
  };

  // Prevent background tab throttling in headless mode
  try {
    Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
  } catch {}
})();
`;

// INJECT SCRIPT FOR MULTI-CAMERA GRID
const INJECT_SCRIPT_GRID = `
(() => {
  if (window.__camIntervals) window.__camIntervals.forEach(clearInterval);
  window.__camIntervals = [];
  window.__camBridgeConfig = { active: true, focusedCameraId: null };

  const canvases = new Map();
  function getCanvas(w, h) {
    const key = w + 'x' + h;
    if (!canvases.has(key)) {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      canvases.set(key, { c, ctx: c.getContext('2d', { alpha: false, willReadFrequently: true }) });
    }
    return canvases.get(key);
  }

  function scanCameras() {
    const players = Array.from(document.querySelectorAll('ghw-mini-player'));
    const meta = players.map((mp, idx) => {
      // Skip camera 6 (Living Room display) in grid metadata if it's handled by dedicated Hub Max tab
      const rawName = mp.querySelector('.footer-name')?.innerText?.trim() || ('Camera ' + (idx + 1));
      const v = mp.querySelector('video');
      const statusText = (mp.querySelector('.camera-status')?.innerText || '').toLowerCase();
      const idleText = (mp.querySelector('ghw-player-idle-details')?.innerText || '').toLowerCase();
      const vw = v ? v.videoWidth : 0;
      const vh = v ? v.videoHeight : 0;
      const ready = v ? v.readyState : 0;
      let status = 'connecting';
      if (vw > 0 && ready >= 2) status = 'live';
      else if (statusText.includes('offline') || idleText.includes('offline')) status = 'offline';
      else if (idleText.includes('couldn') || idleText.includes('error') || idleText.includes('unavailable')) status = 'error';

      return { id: idx, name: rawName, status, width: vw, height: vh };
    });

    if (typeof window.__camBridge === 'function') {
      window.__camBridge(JSON.stringify({ type: 'meta', cameras: meta }));
    }
  }

  window.__retryAllCameras = function() {
    const dialogBtn = document.querySelector('button[aria-label*="watching" i], button[aria-label*="Continue" i], .mat-dialog-actions button');
    if (dialogBtn) { try { dialogBtn.click(); } catch {} }

    let retriedCount = 0;
    const players = Array.from(document.querySelectorAll('ghw-mini-player'));
    players.forEach((mp) => {
      const v = mp.querySelector('video');
      if (v) {
        v.muted = true;
        v.play().catch(() => {});
      }
      const btns = Array.from(mp.querySelectorAll('button, [role="button"], button.mat-mdc-unelevated-button'));
      const retryBtn = btns.find(b => {
        const text = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
        return text.includes('retry') || text.includes('refresh') || text.includes('reconnect');
      });
      if (retryBtn) {
        try {
          retryBtn.click();
          retryBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          retriedCount++;
        } catch {}
      }
    });
    return retriedCount;
  };

  window.__retryCamera = function(idx) {
    const players = Array.from(document.querySelectorAll('ghw-mini-player'));
    const mp = players[idx];
    if (!mp) return;
    const v = mp.querySelector('video');
    if (v) {
      v.muted = true;
      v.play().catch(() => {});
    }
    const btns = Array.from(mp.querySelectorAll('button, [role="button"], button.mat-mdc-unelevated-button'));
    const retryBtn = btns.find(b => {
      const text = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
      return text.includes('retry') || text.includes('refresh') || text.includes('reconnect');
    });
    if (retryBtn) {
      try {
        retryBtn.click();
        retryBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      } catch {}
    }
  };

  function autoKeepAlive() {
    window.__retryAllCameras();
  }

  const lastCaptureTimes = new Map();
  function captureLoop() {
    const cfg = window.__camBridgeConfig || { active: true, focusedCameraId: null };
    if (!cfg.active) return;

    const now = performance.now();
    const players = Array.from(document.querySelectorAll('ghw-mini-player'));
    players.forEach((mp, idx) => {
      const v = mp.querySelector('video');
      if (!v || v.videoWidth === 0 || v.readyState < 2) return;

      const isFocused = Array.isArray(cfg.focusedCamIds) && cfg.focusedCamIds.includes(idx);
      const minInterval = isFocused ? 110 : 850;
      const last = lastCaptureTimes.get(idx) || 0;
      if (now - last < minInterval) return;
      lastCaptureTimes.set(idx, now);

      const aspect = v.videoWidth / v.videoHeight;
      const targetW = isFocused ? Math.min(1280, v.videoWidth) : Math.min(384, v.videoWidth);
      const targetH = Math.round(targetW / aspect);
      const { c, ctx } = getCanvas(targetW, targetH);
      ctx.drawImage(v, 0, 0, targetW, targetH);
      const dataUrl = c.toDataURL('image/jpeg', isFocused ? 0.8 : 0.6);
      const b64 = dataUrl.slice(23);
      if (typeof window.__camBridge === 'function') {
        window.__camBridge(JSON.stringify({ type: 'frame', id: idx, b64 }));
      }
    });
  }

  window.__camIntervals.push(setInterval(scanCameras, 2000));
  window.__camIntervals.push(setInterval(autoKeepAlive, 5000));
  window.__camIntervals.push(setInterval(captureLoop, 100));
  scanCameras();
  return 'installed-grid';
})();
`;

// INJECT SCRIPT FOR NEST HUB MAX DEDICATED STREAM
const INJECT_SCRIPT_HUB = `
(() => {
  if (window.__hubIntervals) window.__hubIntervals.forEach(clearInterval);
  window.__hubIntervals = [];

  let canvas = null;
  let ctx = null;
  let lastTime = 0;

  function captureHubMax() {
    const cfg = window.__camBridgeConfig || { active: true, focusedCameraId: null };
    if (!cfg.active) return;

    const isFocused = Array.isArray(cfg.focusedCamIds) && cfg.focusedCamIds.includes(6);
    const minInterval = isFocused ? 110 : 850;
    const now = performance.now();
    if (now - lastTime < minInterval) return;
    lastTime = now;

    // Only capture from the actual LIVE stream player, NEVER from history playback
    const streamPlayer = document.querySelector('ghw-stream-player');
    const v = streamPlayer?.querySelector('video');
    const isLive = v && !v.paused && v.videoWidth > 0 && v.readyState >= 2;

    if (isLive) {
      const targetW = isFocused ? Math.min(1280, v.videoWidth) : 640;
      const aspect = v.videoWidth / v.videoHeight;
      const targetH = Math.round(targetW / aspect);

      if (!canvas || canvas.width !== targetW || canvas.height !== targetH) {
        canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
      }

      ctx.drawImage(v, 0, 0, targetW, targetH);
      const dataUrl = canvas.toDataURL('image/jpeg', isFocused ? 0.8 : 0.65);
      const b64 = dataUrl.slice(23);

      if (typeof window.__camBridge === 'function') {
        window.__camBridge(JSON.stringify({
          type: 'hub_frame',
          id: 6,
          name: 'Living Room display',
          status: 'live',
          width: v.videoWidth,
          height: v.videoHeight,
          b64
        }));
      }
    } else {
      // Live stream is not streaming in Google Home Web
      if (typeof window.__camBridge === 'function') {
        window.__camBridge(JSON.stringify({
          type: 'hub_status',
          id: 6,
          name: 'Living Room display',
          status: 'error'
        }));
      }
    }
  }

  function keepAliveHub() {
    // If Google Home Web shows the Retry button, auto-click it
    const streamPlayer = document.querySelector('ghw-single-cam-view');
    const btns = Array.from(streamPlayer?.querySelectorAll('button') || []);
    const retryBtn = btns.find(b => b.innerText && b.innerText.includes('Retry'));
    if (retryBtn) { try { retryBtn.click(); } catch {} }
  }

  window.__hubIntervals.push(setInterval(captureHubMax, 60));
  window.__hubIntervals.push(setInterval(keepAliveHub, 3000));
  return 'installed-hub-v2';
})();
`;

async function connectToChromeCdp() {
  if (cdpWs && (cdpWs.readyState === WebSocket.OPEN || cdpWs.readyState === WebSocket.CONNECTING)) return;
  try {
    const ver = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    let tabs = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();

    // Ensure Grid tab exists
    let gridTab = tabs.find((t) => t.type === 'page' && t.url.includes('/cameras/grid'));
    if (!gridTab) {
      const newRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(GRID_URL)}`, { method: 'PUT' });
      gridTab = await newRes.json();
    }

    // Close any extra tabs (excluding /cameras/grid)
    let devicesTab = null;
    for (const t of tabs) {
      if (t.type === 'page' && t.id !== gridTab.id && !t.url.includes('/cameras/grid')) {
        try { fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${t.id}`); } catch {}
      }
    }
    let hubTab = null;

    if (!ver.webSocketDebuggerUrl) {
      setTimeout(connectToChromeCdp, 3000);
      return;
    }

    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    cdpWs = ws;

    ws.onopen = () => {
      // Attach to Grid Tab
      if (gridTab) {
        ws.send(JSON.stringify({
          id: 101,
          method: 'Target.attachToTarget',
          params: { targetId: gridTab.id, flatten: true },
        }));
      }
      // Attach to Hub Max Tab
      if (hubTab) {
        ws.send(JSON.stringify({
          id: 102,
          method: 'Target.attachToTarget',
          params: { targetId: hubTab.id, flatten: true },
        }));
      }
      // Attach to Devices Tab
      if (devicesTab) {
        ws.send(JSON.stringify({
          id: 103,
          method: 'Target.attachToTarget',
          params: { targetId: devicesTab.id, flatten: true },
        }));
      }
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);

        if (msg.id && pendingCdpCalls.has(msg.id)) {
          const { resolve, reject } = pendingCdpCalls.get(msg.id);
          pendingCdpCalls.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || 'CDP Error'));
          else resolve(msg.result);
          return;
        }

        // Attached to Grid Tab
        if (msg.id === 101 && msg.result?.sessionId) {
          gridSessionId = msg.result.sessionId;
          console.log('[CDP] Attached to Grid tab');
          cdpSend(gridSessionId, 'Page.enable');
          cdpSend(gridSessionId, 'Runtime.enable');
          cdpSend(gridSessionId, 'Runtime.addBinding', { name: '__camBridge' });
          cdpSend(gridSessionId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
          cdpSend(gridSessionId, 'Page.setWebLifecycleState', { state: 'active' });
          cdpSend(gridSessionId, 'Emulation.setDeviceMetricsOverride', {
            width: 1280,
            height: 1800,
            deviceScaleFactor: 1,
            mobile: false
          });
          cdpSend(gridSessionId, 'Page.addScriptToEvaluateOnNewDocument', { source: PRE_INJECT_SCRIPT });
          cdpSend(gridSessionId, 'Runtime.evaluate', { expression: PRE_INJECT_SCRIPT });

          // Reload once on initial attach to guarantee PRE_INJECT_SCRIPT is active from HTML head
          cdpSend(gridSessionId, 'Page.reload');

          setTimeout(() => {
            cdpSend(gridSessionId, 'Runtime.evaluate', { expression: INJECT_SCRIPT_GRID });
            cdpConnected = true;
            syncViewerConfigToPages();
            broadcastStatus();
          }, 6000);
        }

        if (msg.method === 'Page.loadEventFired' && msg.sessionId === gridSessionId) {
          console.log('[CDP] Grid page reloaded, re-injecting INJECT_SCRIPT_GRID');
          cdpSend(gridSessionId, 'Emulation.setDeviceMetricsOverride', {
            width: 1280,
            height: 1800,
            deviceScaleFactor: 1,
            mobile: false
          });
          setTimeout(() => {
            cdpSend(gridSessionId, 'Runtime.evaluate', { expression: INJECT_SCRIPT_GRID });
            syncViewerConfigToPages();
          }, 1500);
        }

        // Attached to Hub Max Tab
        if (msg.id === 102 && msg.result?.sessionId) {
          hubSessionId = msg.result.sessionId;
          console.log('[CDP] Attached to Hub Max tab');
          cdpSend(hubSessionId, 'Runtime.enable');
          cdpSend(hubSessionId, 'Page.enable');
          cdpSend(hubSessionId, 'Runtime.addBinding', { name: '__camBridge' });
          cdpSend(hubSessionId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
          cdpSend(hubSessionId, 'Page.setWebLifecycleState', { state: 'active' });
          setTimeout(() => {
            cdpSend(hubSessionId, 'Runtime.evaluate', { expression: INJECT_SCRIPT_HUB });
            syncViewerConfigToPages();
          }, 400);
        }

        // Attached to Devices Tab
        if (msg.id === 103 && msg.result?.sessionId) {
          devicesSessionId = msg.result.sessionId;
          console.log('[CDP] Attached to Devices tab');
          cdpSend(devicesSessionId, 'Runtime.enable');
          cdpSend(devicesSessionId, 'Page.enable');
          cdpSend(devicesSessionId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
          cdpSend(devicesSessionId, 'Page.setWebLifecycleState', { state: 'active' });
        }

        if (msg.method === 'Target.detachedFromTarget') {
          if (msg.params?.sessionId === gridSessionId) gridSessionId = null;
          if (msg.params?.sessionId === hubSessionId) hubSessionId = null;
          if (msg.params?.sessionId === devicesSessionId) devicesSessionId = null;
          if (!gridSessionId && !hubSessionId) {
            cdpConnected = false;
            broadcastStatus();
            setTimeout(connectToChromeCdp, 2000);
          }
        }

        if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__camBridge') {
          const data = JSON.parse(msg.params.payload);
          if (data.type === 'meta' && Array.isArray(data.cameras)) {
            for (const item of data.cameras) {
              if (item.id === 6 && cameras.has(6) && cameras.get(6).status === 'live') {
                continue; // keep live status from Hub Max tab
              }
              let existing = cameras.get(item.id);
              if (!existing) {
                existing = {
                  ...item,
                  fps: 0,
                  lastFrameAt: 0,
                  jpegBuffer: null,
                  _frameCount: 0,
                  _lastFpsTick: Date.now(),
                };
                cameras.set(item.id, existing);
              } else {
                existing.name = item.name;
                if (item.id !== 6 || existing.status !== 'live') {
                  existing.status = item.status;
                  existing.width = item.width;
                  existing.height = item.height;
                }
              }
            }
            broadcastStatus();
          } else if (data.type === 'frame') {
            pushJpegFrame(data.id, data.b64);
          } else if (data.type === 'hub_frame') {
            // Received frame from dedicated Nest Hub Max tab
            pushJpegFrame(6, data.b64, {
              name: 'Living Room display',
              width: data.width,
              height: data.height,
            });
          } else if (data.type === 'hub_status') {
            let existing = cameras.get(6);
            if (existing && existing.status !== data.status) {
              existing.status = data.status;
              broadcastStatus();
            }
          }
        }
      } catch {}
    };

    ws.onclose = () => {
      cdpConnected = false;
      gridSessionId = null;
      hubSessionId = null;
      devicesSessionId = null;
      cdpWs = null;
      broadcastStatus();
      if (totalActiveViewers() > 0) setTimeout(connectToChromeCdp, 3000);
    };

    ws.onerror = (err) => {
      console.error('[CDP WS Error]:', err?.message || err);
      try { ws.close(); } catch {}
    };
  } catch (err) {
    console.error('[CDP Connection Error]:', err?.message || err);
    cdpConnected = false;
    setTimeout(connectToChromeCdp, 3000);
  }
}

const SMARTTHINGS_BIN = '/usr/local/bin/smartthings';
const SMARTTHINGS_CREDS = path.join(process.env.HOME || '/home/pi', '.config', '@smartthings', 'cli', 'credentials.json');
const FAVORITES_FILE = path.join(__dirname, 'favorites.json');
const CONTROLLABLE_CAPS = new Set(['switch', 'switchLevel', 'lock', 'fanSpeed']);
let stDevicesCache = { ts: 0, items: [] };
const stStatusCache = new Map();

function getSmartThingsToken() {
  const home = process.env.HOME || '/home/pi';
  const candidates = [
    path.join(__dirname, 'smartthings_credentials.json'),
    path.join(home, '.local', 'share', '@smartthings', 'cli', 'credentials.json'),
    path.join(home, '.config', '@smartthings', 'cli', 'credentials.json'),
  ];
  let best = null;
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      for (const entry of Object.values(raw)) {
        if (!entry || !entry.accessToken) continue;
        const exp = entry.expires ? Date.parse(entry.expires) : 0;
        if (!best || exp > best.exp) best = { token: entry.accessToken, exp };
      }
    } catch {}
  }
  if (!best) throw new Error('Missing SmartThings accessToken');
  return best.token;
}

const stHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, family: 4 });
const stStatusAgent = new https.Agent({ keepAlive: true, maxSockets: 32, family: 4 });

function smartThingsRequest(method, apiPath, body = null, { timeoutMs = 8000, agent = stHttpsAgent } = {}) {
  return new Promise((resolve, reject) => {
    let token;
    try {
      token = getSmartThingsToken();
    } catch (e) {
      return reject(e);
    }
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        hostname: 'api.smartthings.com',
        path: '/v1' + apiPath,
        method,
        agent,
        family: 4,
        timeout: timeoutMs,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(data ? JSON.parse(data) : {});
            } catch {
              resolve({});
            }
          } else {
            const err = new Error(`SmartThings HTTP ${res.statusCode}: ${data.slice(0, 200)}`);
            err.statusCode = res.statusCode;
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('SmartThings API timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function stApi(method, apiPath, body = null, reqOpts = {}) {
  try {
    return await smartThingsRequest(method, apiPath, body, reqOpts);
  } catch (e) {
    if (e.statusCode === 401) {
      await runSmartThings(['devices', '--json'], 15000);
      return await smartThingsRequest(method, apiPath, body, reqOpts);
    }
    throw e;
  }
}

function runSmartThings(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32' && !fs.existsSync(SMARTTHINGS_BIN)) {
      execFile(
        'ssh',
        [
          '-i', 'C:\\Users\\scoot\\.ssh\\id_ed25519',
          '-o', 'BatchMode=yes',
          '-o', 'StrictHostKeyChecking=no',
          '-o', 'ConnectTimeout=5',
          'pi@YOUR_PI_IP',
          '/usr/local/bin/smartthings devices --json >/dev/null 2>&1; cat ~/.local/share/@smartthings/cli/credentials.json'
        ],
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err || !stdout || !stdout.trim().startsWith('{')) {
            return reject(new Error(stderr?.trim() || err?.message || 'Pi SmartThings refresh failed'));
          }
          try {
            JSON.parse(stdout);
            fs.writeFileSync(path.join(__dirname, 'smartthings_credentials.json'), stdout);
            resolve('refreshed');
          } catch (e) {
            reject(e);
          }
        }
      );
      return;
    }
    execFile(SMARTTHINGS_BIN, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr?.trim() || err.message));
      resolve(stdout);
    });
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function readFavorites() {
  try {
    const raw = fs.readFileSync(FAVORITES_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      cameras: Array.isArray(parsed.cameras) ? parsed.cameras : [],
      devices: Array.isArray(parsed.devices) ? parsed.devices : [],
      hiddenCameras: Array.isArray(parsed.hiddenCameras) ? parsed.hiddenCameras : [],
    };
  } catch {
    return { cameras: [], devices: [], hiddenCameras: [] };
  }
}

function writeFavorites(favs) {
  const clean = {
    cameras: Array.isArray(favs.cameras) ? favs.cameras : [],
    devices: Array.isArray(favs.devices) ? favs.devices : [],
    hiddenCameras: Array.isArray(favs.hiddenCameras) ? favs.hiddenCameras : [],
  };
  fs.writeFileSync(FAVORITES_FILE, JSON.stringify(clean, null, 2));
  return clean;
}

async function getSmartThingsDevices(forceRefresh = false) {
  if (!forceRefresh && stDevicesCache.items.length > 0 && Date.now() - stDevicesCache.ts < 60000) {
    return stDevicesCache.items;
  }
  const resp = await stApi('GET', '/devices?max=200');
  const raw = resp.items || [];
  const items = raw
    .map((d) => {
      const caps = [];
      for (const comp of d.components || []) {
        for (const c of comp.capabilities || []) {
          if (CONTROLLABLE_CAPS.has(c.id) && !caps.includes(c.id)) caps.push(c.id);
        }
      }
      if (caps.length === 0) return null;
      return {
        id: d.deviceId,
        label: d.label || d.name || d.deviceId,
        capabilities: caps,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.label.localeCompare(b.label));
  stDevicesCache = { ts: Date.now(), items };
  return items;
}

function extractDeviceState(statusJson) {
  const main = statusJson?.components?.main || {};
  return {
    switch: main.switch?.switch?.value || null,
    level: typeof main.switchLevel?.level?.value === 'number' ? main.switchLevel.level.value : null,
    lock: main.lock?.lock?.value || null,
    fanSpeed: typeof main.fanSpeed?.fanSpeed?.value === 'number' ? main.fanSpeed.fanSpeed.value : null,
    ts: Date.now(),
  };
}

async function getDeviceStatuses(ids, { maxAgeMs = 15000 } = {}) {
  const results = {};
  const now = Date.now();
  const queue = [];
  for (const id of new Set(ids)) {
    if (!id) continue;
    const cached = stStatusCache.get(id);
    if (cached && now - (cached.ts || 0) < maxAgeMs) {
      results[id] = cached;
    } else {
      queue.push(id);
    }
  }
  const concurrency = 25;
  async function worker() {
    while (queue.length > 0) {
      const id = queue.shift();
      try {
        const statusJson = await stApi('GET', `/devices/${id}/status`, null, { timeoutMs: 2500, agent: stStatusAgent });
        const state = extractDeviceState(statusJson);
        stStatusCache.set(id, state);
        results[id] = state;
      } catch {
        results[id] = stStatusCache.get(id) || {};
      }
    }
  }
  if (queue.length > 0) {
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  }
  return results;
}

// Background-warm SmartThings device list + statuses so tablet loads & commands stay fast
async function warmSmartThingsCache() {
  try {
    const items = await getSmartThingsDevices(false);
    await getDeviceStatuses(items.map((d) => d.id), { maxAgeMs: 40000 });
  } catch {}
}
setTimeout(warmSmartThingsCache, 2000);
setInterval(warmSmartThingsCache, 45000);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (url.pathname === '/' || url.pathname === '/index.html') {
    const htmlPath = path.join(__dirname, 'index.html');
    fs.readFile(htmlPath, (err, content) => {
      if (err) {
        res.writeHead(500);
        res.end('Error loading index.html');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(content);
    });
    return;
  }

  if (url.pathname === '/sortable.min.js') {
    const jsPath = path.join(__dirname, 'sortable.min.js');
    fs.readFile(jsPath, (err, content) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      res.end(content);
    });
    return;
  }

  if (url.pathname === '/manifest.json') {
    const p = path.join(__dirname, 'manifest.json');
    fs.readFile(p, (err, content) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
      res.end(content);
    });
    return;
  }

  if (url.pathname === '/icon.svg') {
    const p = path.join(__dirname, 'icon.svg');
    fs.readFile(p, (err, content) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(content);
    });
    return;
  }

  if (url.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(getStatusPayload()));
    return;
  }

  if (url.pathname === '/api/system') {
    (systemStats ? Promise.resolve() : sampleSystemStats()).then(() => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify({ current: systemStats, history: systemHistory }));
    });
    return;
  }

  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    sseClients.add(res);
    syncViewerConfigToPages();
    broadcastStatus();
    req.on('close', () => {
      sseClients.delete(res);
      syncViewerConfigToPages();
    });
    return;
  }

  const streamMatch = url.pathname.match(/^\/stream\/(\d+)\.mjpg$/);
  if (streamMatch) {
    const camId = parseInt(streamMatch[1], 10);
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'close',
    });
    if (!mjpegClients.has(camId)) mjpegClients.set(camId, new Set());
    mjpegClients.get(camId).add(res);
    syncViewerConfigToPages();

    const cam = cameras.get(camId);
    if (cam && cam.jpegBuffer) {
      const buf = cam.jpegBuffer;
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
      res.write(buf);
      res.write('\r\n');
    }

    req.on('close', () => {
      mjpegClients.get(camId)?.delete(res);
      syncViewerConfigToPages();
    });
    return;
  }

  const snapMatch = url.pathname.match(/^\/snapshot\/(\d+)\.jpg$/);
  if (snapMatch) {
    const camId = parseInt(snapMatch[1], 10);
    const cam = cameras.get(camId);
    if (cam && cam.jpegBuffer) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
      res.end(cam.jpegBuffer);
    } else {
      res.writeHead(404);
      res.end('No frame');
    }
    return;
  }

let thermostatCache = null;

function setGridCapturePaused(paused) {
  if (!gridSessionId || !cdpWs || cdpWs.readyState !== WebSocket.OPEN) return;
  cdpSend(gridSessionId, 'Runtime.evaluate', {
    expression: `if (window.__camBridgeConfig) window.__camBridgeConfig.active = ${!paused};`,
  });
}

const THERMO_READ_EXPR = `(() => {
  const m = document.body.innerText.match(/(?:\\w+\\s+)?The AC[\\s\\S]{0,140}/);
  if (!m) return { ok: false, error: 'Not found' };
  const block = m[0];
  const indoor = block.match(/Indoor\\s+(\\d+)/i);
  const range = block.match(/(\\d+)\\s*[Â·\\n\\r]+\\s*(\\d+)/);
  const single = block.match(/\\n(\\d+)\\n/);
  let mode = null;
  if (block.includes('mode_dual')) mode = 'heatcool';
  else if (block.includes('local_fire_department')) mode = 'heat';
  else if (block.includes('ac_unit')) mode = 'cool';
  else if (block.includes('power_settings_new')) mode = 'off';
  else if (block.includes('eco')) mode = 'eco';
  return {
    ok: true,
    name: 'Hallway (The AC)',
    mode,
    indoor: indoor ? Number(indoor[1]) : null,
    low: range ? Number(range[1]) : (single ? Number(single[1]) : null),
    high: range ? Number(range[2]) : null
  };
})()`;

async function refreshThermostatCache() {
  setGridCapturePaused(true);
  await new Promise((r) => setTimeout(r, 500));
  try {
    const r = await evalDevicesTab(THERMO_READ_EXPR);
    const val = r?.result?.value;
    if (val && val.ok && val.low != null) thermostatCache = val;
    return val || thermostatCache || { ok: false };
  } catch {
    return thermostatCache || { ok: false };
  } finally {
    setGridCapturePaused(false);
  }
}
let devices9223Ws = null;
let devices9223Connecting = null;
let devices9223CallId = 1;
const devices9223Pending = new Map();

function fetch9223Json(apiPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: 9223, path: apiPath, method, agent: false, timeout: 3000, headers: { Connection: 'close' } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('9223 HTTP timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function getDevices9223Ws() {
  if (devices9223Ws && devices9223Ws.readyState === WebSocket.OPEN) return devices9223Ws;
  if (devices9223Connecting) return devices9223Connecting;
  devices9223Connecting = (async () => {
    const tabs = await fetch9223Json('/json/list');
    let t = tabs.find((x) => x.type === 'page' && x.url.includes('/devices'));
    if (!t) {
      t = await fetch9223Json(`/json/new?${encodeURIComponent(DEVICES_URL)}`, 'PUT');
      await new Promise((r) => setTimeout(r, 4000));
    }
    if (!t || !t.webSocketDebuggerUrl) throw new Error('Devices tab unavailable');
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      const openTimer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('Devices WS open timeout')); }, 5000);
      ws.on('open', () => {
        clearTimeout(openTimer);
        devices9223Ws = ws;
        resolve(ws);
      });
      ws.on('message', (raw) => {
        try {
          const m = JSON.parse(raw.toString());
          if (m.id && devices9223Pending.has(m.id)) {
            const { resolve: res, reject: rej, timer } = devices9223Pending.get(m.id);
            clearTimeout(timer);
            devices9223Pending.delete(m.id);
            if (m.error) rej(new Error(m.error.message || 'CDP Error'));
            else res(m.result);
          }
        } catch {}
      });
      ws.on('close', () => {
        if (devices9223Ws === ws) devices9223Ws = null;
        for (const [id, p] of devices9223Pending.entries()) {
          clearTimeout(p.timer);
          p.reject(new Error('Devices WS closed'));
          devices9223Pending.delete(id);
        }
      });
      ws.on('error', (e) => {
        clearTimeout(openTimer);
        if (devices9223Ws === ws) devices9223Ws = null;
        reject(e);
      });
    });
  })();
  try {
    return await devices9223Connecting;
  } finally {
    devices9223Connecting = null;
  }
}

async function evalDevicesTab(expression) {
  const ws = await getDevices9223Ws();
  const id = devices9223CallId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      devices9223Pending.delete(id);
      try { ws.close(); } catch {}
      devices9223Ws = null;
      reject(new Error('Devices tab eval timeout'));
    }, 8000);
    devices9223Pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  });
}

  if (url.pathname === '/api/googlehome/thermostat' && req.method === 'GET') {
    if (thermostatCache && thermostatCache.ok && thermostatCache.low != null) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(thermostatCache));
      return;
    }
    refreshThermostatCache()
      .then((val) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(val));
      })
      .catch((e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    return;
  }

  if (url.pathname === '/api/googlehome/thermostat/mode' && req.method === 'POST') {
    readJsonBody(req)
      .then(async (body) => {
        const mode = String(body.mode || '').toLowerCase();
        console.log('[THERMO] Switching mode to:', mode);
        setGridCapturePaused(true);
        await new Promise((r) => setTimeout(r, 500));
        try {
          await evalDevicesTab(`(() => {
            const btn = document.querySelector('button[aria-label="Open thermostat modes menu"]');
            if (!btn) return false;
            btn.click();
            return true;
          })()`);
          await new Promise((r) => setTimeout(r, 450));
          const pickExpr = `(() => {
            const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], .cdk-overlay-container button, .cdk-overlay-container [role="button"]'));
            const match = items.find(el => {
              const t = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
              if ('${mode}' === 'heatcool') return (t.includes('heat') && t.includes('cool')) || t.includes('auto');
              if ('${mode}' === 'heat') return t.includes('heat') && !t.includes('cool');
              if ('${mode}' === 'cool') return t.includes('cool') && !t.includes('heat');
              if ('${mode}' === 'off') return /\\boff\\b/.test(t);
              return false;
            });
            if (match) { match.click(); return true; }
            const backdrop = document.querySelector('.cdk-overlay-backdrop');
            if (backdrop) backdrop.click();
            return false;
          })()`;
          const picked = await evalDevicesTab(pickExpr);
          await new Promise((r) => setTimeout(r, 700));
          const readExpr = `(() => {
            const m = document.body.innerText.match(/(?:\\w+\\s+)?The AC[\\s\\S]{0,140}/);
            if (!m) return { ok: false };
            const block = m[0];
            const indoor = block.match(/Indoor\\s+(\\d+)/i);
            const range = block.match(/(\\d+)\\s*[Â·\\n\\r]+\\s*(\\d+)/);
            const single = block.match(/\\n(\\d+)\\n/);
            let curMode = null;
            if (block.includes('mode_dual')) curMode = 'heatcool';
            else if (block.includes('local_fire_department')) curMode = 'heat';
            else if (block.includes('ac_unit')) curMode = 'cool';
            else if (block.includes('power_settings_new')) curMode = 'off';
            return { ok: true, changed: ${Boolean(picked?.result?.value)}, name: 'Hallway (The AC)', mode: curMode, indoor: indoor ? Number(indoor[1]) : null, low: range ? Number(range[1]) : (single ? Number(single[1]) : null), high: range ? Number(range[2]) : null };
          })()`;
          const state = await evalDevicesTab(readExpr);
          const val = state?.result?.value || { ok: true };
          console.log('[THERMO] Mode result:', JSON.stringify(val));
          if (val && val.ok && val.low != null) thermostatCache = val;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(val));
        } finally {
          setGridCapturePaused(false);
        }
      })
      .catch((e) => {
        setGridCapturePaused(false);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    return;
  }

  if (url.pathname === '/api/googlehome/thermostat/adjust' && req.method === 'POST') {
    readJsonBody(req)
      .then(async (body) => {
        const delta = Number(body.delta || 0);
        const btnText = delta < 0 ? 'remove' : 'add';
        const clickExpr = `(() => {
          const all = Array.from(document.querySelectorAll('*'));
          const title = all.find(el => el.childNodes.length === 1 && el.textContent.trim() === 'The AC');
          if (!title) return false;
          let p = title.parentElement;
          for (let i = 0; i < 6 && p; i++) {
            const btns = Array.from(p.querySelectorAll('button, [role="button"]'));
            const target = btns.find(b => b.innerText.includes('${btnText}') || (b.getAttribute('aria-label') || '').toLowerCase().includes('${delta < 0 ? 'decrease' : 'increase'}'));
            if (target) { target.click(); return true; }
            p = p.parentElement;
          }
          return false;
        })()`;
        const clicked = await evalDevicesTab(clickExpr);
        await new Promise((r) => setTimeout(r, 600));
        const readExpr = `(() => {
          const m = document.body.innerText.match(/The AC[\\s\\S]{0,120}/);
          if (!m) return { ok: false };
          const block = m[0];
          const indoor = block.match(/Indoor\\s+(\\d+)/i);
          const range = block.match(/(\\d+)\\s*[Â·\\n\\r]+\\s*(\\d+)/);
          return { ok: true, clicked: ${Boolean(clicked?.result?.value)}, name: 'Hallway (The AC)', indoor: indoor ? Number(indoor[1]) : null, low: range ? Number(range[1]) : null, high: range ? Number(range[2]) : null };
        })()`;
        const state = await evalDevicesTab(readExpr);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state?.result?.value || { ok: true }));
      })
      .catch((e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    return;
  }

  if (url.pathname === '/api/favorites') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(readFavorites()));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req)
        .then((body) => {
          const saved = writeFavorites(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(saved));
        })
        .catch((e) => {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        });
      return;
    }
  }

  if (url.pathname === '/api/smartthings/devices' && req.method === 'GET') {
    const refresh = url.searchParams.get('refresh') === '1';
    getSmartThingsDevices(refresh)
      .then((items) => {
        const withCached = items.map((d) => ({ ...d, state: stStatusCache.get(d.id) || null }));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify({ devices: withCached }));
      })
      .catch((e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  if (url.pathname === '/api/smartthings/statuses' && req.method === 'POST') {
    readJsonBody(req)
      .then(async (body) => {
        const ids = Array.isArray(body.ids) ? body.ids : [];
        const statuses = await getDeviceStatuses(ids);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ statuses }));
      })
      .catch((e) => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  if (url.pathname === '/api/smartthings/command' && req.method === 'POST') {
    readJsonBody(req)
      .then(async (body) => {
        const { deviceId, capability, command, args } = body;
        if (!deviceId || !CONTROLLABLE_CAPS.has(capability) || !/^[a-zA-Z0-9_]+$/.test(command || '')) {
          throw new Error('Invalid SmartThings command');
        }
        const cmdArgs = Array.isArray(args) && args.length > 0 ? args.map((a) => Number(a)) : [];
        await stApi('POST', `/devices/${deviceId}/commands`, {
          commands: [{ component: 'main', capability, command, ...(cmdArgs.length ? { arguments: cmdArgs } : {}) }],
        });
        let state = stStatusCache.get(deviceId) || {};
        if (capability === 'switch') state = { ...state, switch: command, ts: Date.now() };
        if (capability === 'lock') state = { ...state, lock: command === 'lock' ? 'locked' : 'unlocked', ts: Date.now() };
        if (capability === 'switchLevel' && Array.isArray(args)) state = { ...state, level: Number(args[0]), switch: Number(args[0]) > 0 ? 'on' : 'off', ts: Date.now() };
        if (capability === 'fanSpeed' && Array.isArray(args)) state = { ...state, fanSpeed: Number(args[0]), ts: Date.now() };
        stStatusCache.set(deviceId, state);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, state }));
      })
      .catch((e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  if (url.pathname === '/api/focus' && req.method === 'POST') {
    const idParam = url.searchParams.get('id');
    focusedCameraId = idParam !== null && idParam !== '' ? parseInt(idParam, 10) : null;
    syncViewerConfigToPages();
    broadcastStatus();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, focusedCameraId }));
    return;
  }

  if (url.pathname === '/api/retry' && req.method === 'POST') {
    const idParam = url.searchParams.get('id');
    const forceReload = url.searchParams.get('reload') === '1';

    if (gridSessionId) {
      if (idParam === 'all') {
        if (forceReload) {
          console.log('[API Retry] Force reload requested, reloading Grid tab...');
          cdpSend(gridSessionId, 'Page.reload');
        } else {
          const expr = `(typeof window.__retryAllCameras === 'function') ? window.__retryAllCameras() : 0`;
          cdpCall(gridSessionId, 'Runtime.evaluate', { expression: expr, returnByValue: true })
            .then((res) => {
              const count = res?.result?.value || 0;
              console.log(`[API Retry] Retried ${count} cameras via buttons`);
              if (count === 0) {
                console.log('[API Retry] No retry buttons found; reloading Grid tab...');
                cdpSend(gridSessionId, 'Page.reload');
              }
            })
            .catch(() => {
              cdpSend(gridSessionId, 'Page.reload');
            });
        }
      } else {
        cdpSend(gridSessionId, 'Runtime.evaluate', { expression: `window.__retryCamera && window.__retryCamera(${parseInt(idParam, 10)})` });
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname === '/api/exec') {
    const q = url.searchParams.get('q') || '1+1';
    cdpCall(gridSessionId, 'Runtime.evaluate', { expression: q, returnByValue: true })
      .then(r => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r.result?.value ?? r));
      })
      .catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  if (url.pathname === '/api/diag') {
    if (!gridSessionId) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Grid tab not attached' }));
      return;
    }
    let expr = `(() => {
      const players = Array.from(document.querySelectorAll('ghw-mini-player'));
      return JSON.stringify(players.map((mp, i) => {
        const v = mp.querySelector('video');
        return {
          idx: i,
          name: mp.querySelector('.footer-name')?.innerText?.trim(),
          classes: mp.className,
          statusText: mp.querySelector('.camera-status')?.innerText,
          idleText: mp.querySelector('ghw-player-idle-details')?.innerText,
          video: v ? {
            paused: v.paused,
            readyState: v.readyState,
            videoWidth: v.videoWidth,
            videoHeight: v.videoHeight,
            muted: v.muted,
            currentTime: v.currentTime,
            hasSrcObject: !!v.srcObject
          } : null,
          buttons: Array.from(mp.querySelectorAll('button')).map(b => (b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean)
        };
      }));
    })()`;
    if (url.searchParams.get('html') === '1') {
      expr = 'document.querySelector("ghw-mini-player")?.innerHTML || "no player"';
    }
    cdpCall(gridSessionId, 'Runtime.evaluate', { expression: expr, returnByValue: true })
      .then((result) => {
        const val = result?.result?.value;
        if (typeof val === 'string' && val.startsWith('{') || typeof val === 'string' && val.startsWith('[')) {
          try {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
            res.end(JSON.stringify(JSON.parse(val), null, 2));
            return;
          } catch {}
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(typeof val === 'string' ? val : JSON.stringify(val, null, 2));
      })
      .catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
    return;
  }

  if (url.pathname === '/api/debug_shot') {
    if (!gridSessionId) {
      res.writeHead(503);
      res.end('Grid tab not attached');
      return;
    }
    cdpCall(gridSessionId, 'Page.captureScreenshot', { format: 'jpeg', quality: 70 })
      .then((result) => {
        if (!result?.data) throw new Error('No screenshot data');
        const buf = Buffer.from(result.data, 'base64');
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' });
        res.end(buf);
      })
      .catch((err) => {
        res.writeHead(500);
        res.end(err.message);
      });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// WebSocket Server
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  wsClients.add(ws);
  syncViewerConfigToPages();

  ws.on('pong', () => { ws.isAlive = true; });

  try {
    ws.send(JSON.stringify(getStatusPayload()));
  } catch {}

  // Send initial frame snapshot for all live cameras
  for (const cam of cameras.values()) {
    if (cam.jpegBuffer && ws.readyState === 1) {
      const packet = Buffer.allocUnsafe(1 + cam.jpegBuffer.length);
      packet[0] = cam.id;
      cam.jpegBuffer.copy(packet, 1);
      try { ws.send(packet, { binary: true }); } catch {}
    }
  }

  ws.on('message', (message) => {
    try {
      const msg = JSON.parse(message.toString());
      if (msg.type === 'focus') {
        ws.focusedId = typeof msg.id === 'number' ? msg.id : null;
        syncViewerConfigToPages();
      } else if (msg.type === 'retry') {
        if (gridSessionId) {
          if (msg.id === 'all') {
            if (msg.reload) {
              console.log('[WS Retry] Force reload requested, reloading Grid tab...');
              cdpSend(gridSessionId, 'Page.reload');
            } else {
              const expr = `(typeof window.__retryAllCameras === 'function') ? window.__retryAllCameras() : 0`;
              cdpCall(gridSessionId, 'Runtime.evaluate', { expression: expr, returnByValue: true })
                .then((res) => {
                  const count = res?.result?.value || 0;
                  console.log(`[WS Retry] Retried ${count} cameras via buttons`);
                  if (count === 0) {
                    console.log('[WS Retry] No buttons found; reloading Grid tab...');
                    cdpSend(gridSessionId, 'Page.reload');
                  }
                })
                .catch(() => cdpSend(gridSessionId, 'Page.reload'));
            }
          } else {
            cdpSend(gridSessionId, 'Runtime.evaluate', { expression: `window.__retryCamera && window.__retryCamera(${parseInt(msg.id, 10)})` });
          }
        }
      }
    } catch {}
  });

  ws.on('close', () => {
    wsClients.delete(ws);
    syncViewerConfigToPages();
  });

  ws.on('error', () => {
    try { ws.terminate(); } catch {}
    wsClients.delete(ws);
    syncViewerConfigToPages();
  });
});

setInterval(() => {
  for (const ws of wsClients) {
    if (ws.isAlive === false) {
      ws.terminate();
      wsClients.delete(ws);
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 15000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Camera Dashboard Server listening on http://0.0.0.0:${PORT}`);
  connectToChromeCdp();
  setTimeout(sampleSystemStats, 2000);
  setInterval(sampleSystemStats, 30000);
  // Self-healing watchdog: recycle 9222 Edge if all live cameras stall >45s while viewers are active, or if free RAM < 320MB
  setInterval(() => {
    if (totalActiveViewers() === 0 || !cdpConnected || camEdgeStarting) return;
    if (Date.now() - camEdgeStartedAt < 45000) return;
    const liveCams = Array.from(cameras.values()).filter((c) => c.status === 'live');
    if (liveCams.length === 0) return;
    const newestFrame = Math.max(...liveCams.map((c) => c.lastFrameAt || 0));
    const stalled = newestFrame > 0 && (Date.now() - newestFrame > 45000);
    const lowRam = systemStats && systemStats.freeMb < 320;
    if (stalled || lowRam) {
      console.log(`[Watchdog] Recycling 9222 Edge (stalled=${stalled}, lowRam=${lowRam})`);
      stopCameraEdge();
      setTimeout(() => {
        if (totalActiveViewers() > 0) ensureCameraEdgeRunning();
      }, 2500);
    }
  }, 15000);
});

