const { app, BrowserWindow, ipcMain, Notification, shell, powerSaveBlocker } = require('electron');
const path = require('path');
const fs   = require('fs');
const { exec, execSync } = require('child_process');

let mainWindow;
let breakWindow = null;
let psBlockerId = null;

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
const STATS_PATH  = path.join(app.getPath('userData'), 'stats.json');

const DEFAULT_CONFIG = {
  theme: 'dark',
  shortBreak: { interval: 20, duration: 2 },
  longBreak:  { interval: 60, duration: 10 },
  soundTheme: 'tibetan', volume: 0.7, soundEnabled: true, autoStart: true,
  activeHours: { enabled: false, start: '09:00', end: '18:00' },
  focusMode: { enabled: false, blockedSites: ['youtube.com','facebook.com','instagram.com','twitter.com','tiktok.com'] },
  pomodoro: { work: 25, shortBreak: 5, longBreak: 15, cycles: 4 },
};

function loadJSON(p, def) {
  try { if (fs.existsSync(p)) { const d=JSON.parse(fs.readFileSync(p,'utf-8')); return {...def,...d}; } } catch(e){}
  return {...def};
}
function saveJSON(p, data) {
  try { fs.writeFileSync(p, JSON.stringify(data,null,2),'utf-8'); } catch(e){}
}

// ── Active hours check ────────────────────────────────────────────────────
function isInActiveHours(cfg) {
  if (!cfg?.activeHours?.enabled) return true;
  const now  = new Date();
  const cur  = now.getHours()*60 + now.getMinutes();
  const [sh,sm] = cfg.activeHours.start.split(':').map(Number);
  const [eh,em] = cfg.activeHours.end.split(':').map(Number);
  return cur >= sh*60+sm && cur <= eh*60+em;
}

// ── Focus mode — hosts file blocking via elevated PowerShell ─────────────
const HOSTS_PATH = 'C:\\Windows\\System32\\drivers\\etc\\hosts';
const BLOCK_MARK = '# BREATHE_BLOCK_START';
const BLOCK_END  = '# BREATHE_BLOCK_END';

// Write a temporary PS1 script and run it elevated via UAC
function runElevatedPS(script) {
  return new Promise((resolve) => {
    const tmpPath = path.join(app.getPath('temp'), 'breathe_hosts.ps1');
    try {
      fs.writeFileSync(tmpPath, script, 'utf-8');
      const cmd = `powershell -Command "Start-Process powershell -ArgumentList '-ExecutionPolicy Bypass -File \\"${tmpPath}\\"' -Verb RunAs -Wait"`;
      exec(cmd, (err) => {
        try { fs.unlinkSync(tmpPath); } catch(e) {}
        resolve(!err);
      });
    } catch(e) {
      resolve(false);
    }
  });
}

function buildHostsBlock(sites) {
  const lines = sites.flatMap(s => [`127.0.0.1 ${s}`, `127.0.0.1 www.${s}`]);
  return [BLOCK_MARK, ...lines, BLOCK_END].join('\r\n');
}

async function enableSiteBlocking(sites) {
  // First try direct write (works if already running as admin)
  try {
    let hosts = fs.readFileSync(HOSTS_PATH, 'utf-8');
    hosts = removeBlockSection(hosts).trimEnd();
    hosts += '\r\n' + buildHostsBlock(sites) + '\r\n';
    fs.writeFileSync(HOSTS_PATH, hosts, 'utf-8');
    execSync('ipconfig /flushdns', { windowsHide: true });
    return { ok: true, method: 'direct' };
  } catch(e) {
    // Not admin — try elevated PowerShell with UAC prompt
    const escapedSites = sites.map(s =>
      `"127.0.0.1 ${s}"`, `"127.0.0.1 www.${s}"`
    ).join(',');
    const ps = `
$hosts = Get-Content -Path "${HOSTS_PATH}" -Raw
$mark  = "${BLOCK_MARK}"
$end   = "${BLOCK_END}"
$start = $hosts.IndexOf($mark)
if ($start -ge 0) {
  $endIdx = $hosts.IndexOf($end)
  if ($endIdx -ge 0) { $hosts = $hosts.Substring(0, $start) + $hosts.Substring($endIdx + $end.Length) }
  else { $hosts = $hosts.Substring(0, $start) }
}
$block = "${BLOCK_MARK}\r\n"
${sites.map(s => `$block += "127.0.0.1 ${s}\r\n127.0.0.1 www.${s}\r\n"`).join('\n')}
$block += "${BLOCK_END}"
$hosts = $hosts.TrimEnd() + "\r\n" + $block + "\r\n"
Set-Content -Path "${HOSTS_PATH}" -Value $hosts -Encoding UTF8
ipconfig /flushdns | Out-Null
`;
    const ok = await runElevatedPS(ps);
    return { ok, method: 'elevated', needsAdmin: !ok };
  }
}

async function disableSiteBlocking() {
  try {
    let hosts = fs.readFileSync(HOSTS_PATH, 'utf-8');
    hosts = removeBlockSection(hosts).trimEnd() + '\r\n';
    fs.writeFileSync(HOSTS_PATH, hosts, 'utf-8');
    execSync('ipconfig /flushdns', { windowsHide: true });
    return { ok: true };
  } catch(e) {
    const ps = `
$hosts = Get-Content -Path "${HOSTS_PATH}" -Raw
$mark  = "${BLOCK_MARK}"
$end   = "${BLOCK_END}"
$start = $hosts.IndexOf($mark)
if ($start -ge 0) {
  $endIdx = $hosts.IndexOf($end)
  if ($endIdx -ge 0) { $hosts = $hosts.Substring(0, $start) + $hosts.Substring($endIdx + $end.Length) }
  else { $hosts = $hosts.Substring(0, $start) }
}
Set-Content -Path "${HOSTS_PATH}" -Value $hosts.TrimEnd() -Encoding UTF8
ipconfig /flushdns | Out-Null
`;
    const ok = await runElevatedPS(ps);
    return { ok };
  }
}

function removeBlockSection(hosts) {
  const start = hosts.indexOf(BLOCK_MARK);
  const end   = hosts.indexOf(BLOCK_END);
  if (start === -1) return hosts;
  return hosts.slice(0, start) + (end !== -1 ? hosts.slice(end + BLOCK_END.length) : '');
}

// ── Windows Do Not Disturb (quiet hours via registry) ─────────────────────
function setWindowsQuietHours(enable) {
  try {
    const val = enable ? '1' : '0';
    execSync(`reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings" /v NOC_GLOBAL_SETTING_TOASTS_ENABLED /t REG_DWORD /d ${enable?'0':'1'} /f`);
    return { ok: true };
  } catch(e) { return { ok: false, error: e.message }; }
}

// ── Break overlay window ───────────────────────────────────────────────────
function showBreakOverlay(data) {
  if (breakWindow && !breakWindow.isDestroyed()) {
    breakWindow.webContents.send('break-data', data);
    breakWindow.focus();
    return;
  }
  breakWindow = new BrowserWindow({
    width: 500, height: 600,
    frame: false, transparent: false,
    alwaysOnTop: true, center: true,
    skipTaskbar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  breakWindow.loadFile('break.html');
  breakWindow.once('ready-to-show', () => {
    breakWindow.show();
    breakWindow.webContents.send('break-data', data);
  });
  breakWindow.on('closed', () => { breakWindow = null; });
}

// ── Main window ────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 480, height: 720,
    minWidth: 420, minHeight: 600,
    frame: false, transparent: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
    show: false,
  });
  mainWindow.loadFile('index.html');
  mainWindow.once('ready-to-show', () => mainWindow.show());
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
  disableSiteBlocking();
  if (psBlockerId !== null) powerSaveBlocker.stop(psBlockerId);
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// ── IPC ────────────────────────────────────────────────────────────────────
ipcMain.handle('load-config', () => loadJSON(CONFIG_PATH, DEFAULT_CONFIG));
ipcMain.handle('save-config', (_, cfg) => { saveJSON(CONFIG_PATH, cfg); return true; });
ipcMain.handle('load-stats',  () => loadJSON(STATS_PATH, {breaks:[],total:0,streak:0,lastDate:'',focusSessions:0,focusMinutes:0}));
ipcMain.handle('save-stats',  (_, s) => { saveJSON(STATS_PATH, s); return true; });

ipcMain.handle('check-active-hours', (_, cfg) => isInActiveHours(cfg));

ipcMain.handle('enable-focus-mode',  (_, sites) => enableSiteBlocking(sites));
ipcMain.handle('disable-focus-mode', ()          => disableSiteBlocking());
ipcMain.handle('set-quiet-hours',    (_, enable)  => setWindowsQuietHours(enable));

ipcMain.handle('show-break-overlay', (_, data) => { showBreakOverlay(data); return true; });
ipcMain.handle('close-break-overlay', () => { if (breakWindow && !breakWindow.isDestroyed()) breakWindow.close(); return true; });

ipcMain.on('window-minimize', () => mainWindow?.minimize());
ipcMain.on('window-close',    () => { disableSiteBlocking(); mainWindow?.close(); });
ipcMain.on('window-hide',     () => mainWindow?.hide());
ipcMain.on('break-action',    (_, action) => {
  mainWindow?.webContents.send('break-action', action);
  if (breakWindow && !breakWindow.isDestroyed()) breakWindow.close();
});

ipcMain.on('open-share-url', (_, url) => shell.openExternal(url));
