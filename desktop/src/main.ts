import { app, BrowserWindow, dialog, ipcMain, session, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync, statSync } from 'node:fs';
import type { Client } from 'ssh2';
import { Role, Endpoint, Auth, type Reading, type Result } from './contract';
import { authenticate, collect, inspect, message, UserError, type Credentials } from './ssh';
import { profiles, remember, checkPin } from './profiles';

const smoke = !app.isPackaged && process.argv.includes('--smoke-test');
const page = pathToFileURL(join(__dirname, 'ui', 'index.html')).href;
const file = join(app.getPath('userData'), 'profiles.json');
let main: BrowserWindow, modal: BrowserWindow | null = null;
const sessions = new Map<Role, { client: Client; host: string }>();
let vpnTarget: string | null = null;

function disconnect(role: Role) {
  const current = sessions.get(role);
  sessions.delete(role);
  current?.client.end();
  if (role === 'dispatcher') {
    vpnTarget = null;
    disconnect('vpn');
  }
}
function accept(data: Reading) {
  if (!data.snapshot) return;
  const { active, monitor } = data.snapshot;
  const target = active.ip ?? monitor.ip;
  if (target !== vpnTarget) disconnect('vpn');
  vpnTarget = target;
}
function script(role: Role) {
  return readFileSync(join(__dirname, role + '.sh'), 'utf8');
}
function makeWindow(parent?: BrowserWindow) {
  const win = new BrowserWindow({
    ...(parent ? { parent, modal: true, width: 610, height: 720, minWidth: 530, minHeight: 530, title: 'Вход по SSH' }
      : { width: 1330, height: 940, minWidth: 940, minHeight: 690, title: 'Nomad VPN Admin' }),
    autoHideMenuBar: true, backgroundColor: '#f4f7fb', show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), nodeIntegration: false,
      contextIsolation: true, sandbox: true, devTools: false, spellcheck: false, webviewTag: false,
      offscreen: smoke
    }
  });
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('will-attach-webview', e => e.preventDefault());
  win.webContents.on('before-input-event', (e, input) => {
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) e.preventDefault();
  });
  win.webContents.on('render-process-gone', () => win.destroy());
  win.once('ready-to-show', () => { if (!smoke) win.show(); });
  return win;
}
function authorize(event: IpcMainInvokeEvent, login = false) {
  const target = login ? modal : main;
  if (!target || target.isDestroyed() || event.sender !== target.webContents ||
      event.senderFrame !== target.webContents.mainFrame || event.senderFrame.url !== page + (login ? '#login' : '')) {
    throw new Error('Вызов запрещён');
  }
}
async function result<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try { return { ok: true, value: await fn() }; }
  catch (e) { return { ok: false, error: message(e) }; }
}
type Attempt = {
  role: Role; target: string | null; controller: AbortController;
  endpoint?: Endpoint; fingerprint?: string; busy?: boolean; data?: Reading;
};
let current: Attempt | undefined;
async function openLogin(role: Role) {
  if (modal) throw new UserError('Окно входа уже открыто.');
  profiles(file);
  if (role === 'vpn' && !vpnTarget) throw new UserError('У диспетчера пока нет адреса VPN-сервера.');
  const w = modal = makeWindow(main);
  const attempt: Attempt = current = { role, target: role === 'vpn' ? vpnTarget : null, controller: new AbortController() };
  return new Promise<Reading | null>((resolve, reject) => {
    w.once('closed', () => {
      attempt.controller.abort();
      modal = null;
      current = undefined;
      resolve(attempt.data ?? null);
    });
    w.loadURL(page + '#login').catch(() => { reject(new UserError('Не удалось открыть вход.')); w.destroy(); });
  });
}
async function connect(a: Attempt, input: Auth) {
  const { endpoint, fingerprint, role, controller } = a;
  if (!endpoint || !fingerprint || fingerprint !== input.fingerprint || !modal) throw new UserError('Проверьте адрес и ключ хоста заново.');
  checkPin(profiles(file), endpoint, fingerprint);
  const auth: Credentials = {};
  if (input.method === 'password') {
    if (!input.secret) throw new UserError('Укажите пароль.');
    auth.password = input.secret;
  } else if (input.method === 'agent') {
    const agent = process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : process.env.SSH_AUTH_SOCK;
    if (!agent) throw new UserError('SSH-агент не запущен.');
    auth.agent = agent;
  } else {
    const choice = await dialog.showOpenDialog(modal, { title: 'Выберите закрытый ключ SSH', properties: ['openFile'] });
    if (choice.canceled) throw new UserError('Выбор ключа отменён.');
    const key = choice.filePaths[0];
    const stat = statSync(key);
    if (!stat.isFile() || stat.size > 65536) throw new UserError('Выберите файл закрытого ключа SSH.');
    auth.privateKey = readFileSync(key);
    if (input.secret) auth.passphrase = input.secret;
  }
  let client: Client | undefined;
  try {
    client = await authenticate(endpoint, fingerprint, auth, controller.signal);
    if (controller.signal.aborted) throw new UserError('Подключение отменено.');
    const data = await collect(client, role, endpoint.host, script(role));
    if (a !== current || controller.signal.aborted || (role === 'vpn' && vpnTarget !== endpoint.host)) {
      throw new UserError('Адрес изменился. Откройте подключение заново.');
    }
    remember(file, { ...endpoint, fingerprint, role });
    disconnect(role);
    sessions.set(role, { client, host: endpoint.host });
    client = undefined;
    accept(data);
    a.data = data;
    modal?.close();
  } finally {
    if (Buffer.isBuffer(auth.privateKey)) auth.privateKey.fill(0);
    client?.end();
  }
}
function register() {
  ipcMain.handle('version', e => { authorize(e); return app.getVersion(); });
  ipcMain.handle('disconnect', e => { authorize(e); modal?.close(); disconnect('dispatcher'); });
  ipcMain.handle('open', (e, role) => {
    authorize(e);
    return result(() => openLogin(Role.parse(role)));
  });
  ipcMain.handle('login', e => {
    authorize(e, true);
    return { role: current!.role, target: current!.target, profiles: profiles(file).filter(p => p.role === current!.role) };
  });
  ipcMain.handle('inspect', (e, raw) => {
    authorize(e, true);
    return result(async () => {
      const a = current!;
      if (a.busy) throw new UserError('Идёт подключение.');
      a.endpoint = undefined;
      const ep = Endpoint.safeParse(raw);
      if (!ep.success) throw new UserError('Проверьте IPv4, порт 1–65535 и имя пользователя.');
      if (a.target && ep.data.host !== a.target) throw new UserError('Выбран другой адрес VPN.');
      a.busy = true;
      try {
        const fingerprint = await inspect(ep.data);
        const known = checkPin(profiles(file), ep.data, fingerprint);
        a.endpoint = ep.data;
        a.fingerprint = fingerprint;
        return { fingerprint, known };
      } finally { a.busy = false; }
    });
  });
  ipcMain.handle('connect', (e, raw) => {
    authorize(e, true);
    return result(async () => {
      const a = current!;
      if (a.busy) throw new UserError('Идёт подключение.');
      a.busy = true;
      try { await connect(a, Auth.parse(raw)); } finally { a.busy = false; }
    });
  });
  ipcMain.handle('read', (e, raw) => {
    authorize(e);
    return result(async () => {
      const role = Role.parse(raw);
      const session = sessions.get(role);
      if (!session) throw new UserError('Подключитесь к серверу заново.');
      const data = await collect(session.client, role, session.host, script(role));
      if (sessions.get(role) !== session) throw new UserError('Сеанс уже завершён.');
      accept(data);
      return data;
    });
  });
}
async function start() {
  if (smoke) app.disableHardwareAcceleration();
  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  main = makeWindow();
  main.on('closed', () => disconnect('dispatcher'));
  register();
  await main.loadURL(page);
  if (smoke) {
    await require('../test/smoke.cjs')(main, () => modal, app.getVersion());
    console.log('SMOKE OK');
    app.exit(0);
  }
}
if (require('electron-squirrel-startup') || !app.requestSingleInstanceLock()) app.quit();
else start().catch(err => { console.error(smoke ? err : 'Ошибка запуска Nomad VPN Admin'); app.exit(1); });
app.on('window-all-closed', () => app.quit());
