$ErrorActionPreference = 'SilentlyContinue'
Stop-Process -Name msedge -Force -ErrorAction SilentlyContinue
Get-NetTCPConnection -LocalPort 8091 -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1

$edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
$dataDir = "C:\Camera-Dashboard\edge-data"
$gridUrl = "https://home.google.com/home/YOUR_HOME_ID/cameras/grid"

Start-Process -FilePath $edge -ArgumentList @(
  "--headless=new",
  "--disable-gpu",
  "--remote-debugging-port=9222",
  "--remote-allow-origins=*",
  "--remote-debugging-address=0.0.0.0",
  "--window-size=1920,3000",
  "--mute-audio",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--user-data-dir=$dataDir",
  "--no-first-run",
  "--no-default-browser-check",
  "--autoplay-policy=no-user-gesture-required",
  $gridUrl
) -WindowStyle Hidden

Start-Sleep -Seconds 3
Set-Location "C:\Camera-Dashboard"
Start-Process -FilePath "node" -ArgumentList "C:\Camera-Dashboard\server.js" -RedirectStandardOutput "C:\Camera-Dashboard\server.log" -RedirectStandardError "C:\Camera-Dashboard\server_err.log" -WindowStyle Hidden

