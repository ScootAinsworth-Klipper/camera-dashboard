(async () => {
  const tabs = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const homeTab = tabs.find(t => t.type === 'page' && t.url.startsWith('https://home.google.com/'));
  const ws = new WebSocket(homeTab.webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  const expr = `
    (() => {
      const players = Array.from(document.querySelectorAll("ghw-mini-player"));
      return players.map((mp, idx) => {
        const v = mp.querySelector("video");
        const statusText = (mp.querySelector('.camera-status')?.innerText || '').replace(/\\s+/g, ' ').trim();
        const idleText = (mp.querySelector('ghw-player-idle-details')?.innerText || '').replace(/\\s+/g, ' ').trim();
        const retryBtn = mp.querySelector('.updated-footer button');
        return {
          idx,
          name: mp.querySelector('.footer-name')?.innerText?.trim(),
          vw: v ? v.videoWidth : 0,
          vh: v ? v.videoHeight : 0,
          paused: v ? v.paused : null,
          readyState: v ? v.readyState : null,
          currentTime: v ? v.currentTime : null,
          statusText,
          idleText,
          hasRetryBtn: !!retryBtn,
          retryBtnText: retryBtn ? retryBtn.innerText.replace(/\\s+/g, ' ').trim() : ''
        };
      });
    })()
  `;
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
  const msg = await new Promise(r => ws.onmessage = e => r(JSON.parse(e.data)));
  console.log(JSON.stringify(msg.result?.result?.value, null, 2));
  ws.close();
})();
