import http from 'node:http';
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, mkdir, open, readFile, rename, rm, stat, statfs } from 'node:fs/promises';
import { networkInterfaces, hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { spawn } from 'node:child_process';
import QRCode from 'qrcode';
import { createStatisticsReporter } from './transfer-statistics.mjs';
import { createLanPeer } from './lan-peer.mjs';
import { createLanDiscovery } from './lan-discovery.mjs';
import { createTrustedLan } from './trusted-lan.mjs';
import { createInternetGateway, INTERNET_API, INTERNET_LIMIT } from './internet-gateway.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const token = () => randomBytes(24).toString('hex');
const ttl = 5 * 60_000;
const sessionTtl = 12 * 60 * 60_000;
const maxRecords = 200;
const fail = (status, message) => Object.assign(new Error(message), { status });

export function safeName(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > 180 ||
      /[\x00-\x1f\x7f<>:"/\\|?*]/u.test(value) || /[. ]$/u.test(value) ||
      /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/iu.test(value) ||
      value === '.' || value === '..') {
    throw fail(400, 'Недопустимое имя файла. Переименуйте файл и повторите.');
  }
  return value;
}

function sameSecret(a, b) {
  if (typeof a !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function jsonBody(req, maximum = 8192) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maximum) throw fail(413, 'Слишком большой запрос.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw fail(400, 'Некорректный JSON.'); }
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function fileSpec(data, maxSize) {
  const name = safeName(data.name);
  if (!Number.isSafeInteger(data.size) || data.size < 0 || data.size > maxSize) {
    throw fail(400, 'Недопустимый размер файла.');
  }
  return { name, size: data.size };
}

async function publishReceivedFile(temporary, folder, name) {
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let index = 0; ; index++) {
    const destination = path.join(folder, index ? `${stem} (${index})${extension}` : name);
    try {
      try { await link(temporary, destination); }
      catch (error) {
        // Some removable or network drives do not support hard links.
        if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error.code)) throw error;
        await copyFile(temporary, destination, constants.COPYFILE_EXCL);
      }
      return destination;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

function openFolder(folder) {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise((resolve, reject) => {
    const child = spawn(command, [folder], { shell: false, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

export async function createApp({
  host = '0.0.0.0', port = 53317,
  storage = path.join(here, 'storage'),
  receivedDirectory,
  assetsDirectory = path.join(here, 'public'),
  maxSize = 100 * 1024 ** 3,
  openReceivedFolder = openFolder,
  openTransferredFile = openFolder,
  onFileReceived = () => {},
  internetEndpoint = INTERNET_API,
  statistics = {},
  discovery = host === '0.0.0.0' && process.env.NEARBY_DISABLE_DISCOVERY !== '1' ? {} : false,
  trustedLan = host === '0.0.0.0' && process.env.NEARBY_DISABLE_TRUSTED_LAN !== '1' ? {} : false,
} = {}) {
  const inbox = receivedDirectory ? path.resolve(receivedDirectory) : path.resolve(storage, 'received');
  const outbox = path.join(storage, 'shared');
  await mkdir(inbox, { recursive: true });
  await mkdir(outbox, { recursive: true });
  const reporter = statistics === false ? null : createStatisticsReporter({ storage, ...statistics });
  const recordTransfer = async (id, size) => {
    try { await reporter?.record(id, size); }
    catch { /* A saved file stays successful if statistics storage is unavailable. */ }
  };
  const pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const adminToken = token();
  const sessions = new Map();
  const connectionUsages = new Map();
  async function recordConnection(req, user, url) {
    if (user.admin) return;
    const requested = url.searchParams.get('connection');
    if (requested !== null && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(requested)) throw fail(400, 'Некорректный идентификатор подключения.');
    const id = requested || user.usageId || connectionUsages.get(user.key) || randomUUID();
    if (connectionUsages.get(user.key) === id) return;
    connectionUsages.set(user.key, id);
    try { await reporter?.recordUsage(id); }
    catch { /* Statistics must not prevent an authenticated connection. */ }
  }
  // Active clients refresh /api/state; discovery and saved trust are not connections.
  const connectedDevices = new Map();
  const presenceTtl = 45_000;
  const attempts = new Map();
  const offers = new Map();
  const shares = new Map();
  const tickets = new Map();
  const internetRequest = createInternetGateway(internetEndpoint);
  const active = new Set();
  const transferRequests = new Set();
  let preparingUpdate = false;
  let closing = false;
  let boundPort;
  const addressScore = value => value.startsWith('192.168.') ? 0 : value.startsWith('10.') ? 1 : 2;
  const readAddresses = () => [...new Set(Object.values(networkInterfaces()).flat()
    .filter(x => x && x.family === 'IPv4' && !x.internal).map(x => x.address))]
    .sort((left, right) => addressScore(left) - addressScore(right));
  let addresses = readAddresses();
  const allowedHosts = new Set(['localhost', '127.0.0.1', ...addresses]);
  if (host !== '0.0.0.0') allowedHosts.add(host);
  let trustedService;
  const peer = createLanPeer({ isSelf: url => allowedHosts.has(url.hostname) && Number(url.port || 80) === boundPort, trusted: () => trustedService });
  const version = JSON.parse(await readFile(path.join(here, 'package.json'), 'utf8')).version;
  let discoveryService;
  let diagnosing = false;
  function updateAddresses() {
    addresses = readAddresses(); allowedHosts.clear();
    for (const address of ['localhost', '127.0.0.1', ...addresses, ...(host === '0.0.0.0' ? [] : [host])]) allowedHosts.add(address);
  }
  const publicOffer = ({ id, name, size, state, created, received, device, error, secure, internet }) =>
    ({ id, name, size, state, created, received, device, error, secure, ...(internet ? {internet:true} : {}) });
  const publicShare = ({ id, name, size, recipientName, created, state, completedAt }) => ({ id, name, size, recipientName, created, state, completedAt });

  function auth(req, adminOnly = false) {
    if (req.socket.encrypted) { if (adminOnly) throw fail(403, 'Нужен локальный владелец.'); return trustedService.authentication(req); }
    const value = req.headers.authorization?.replace(/^Bearer /u, '');
    const remote = req.socket.remoteAddress;
    if (sameSecret(value, adminToken) &&
        ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return { admin: true };
    if (adminOnly) throw fail(403, 'Нужен доступ владельца на этом компьютере.');
    const session = sessions.get(value);
    if (!session || Date.now() - session.created > sessionTtl) {
      throw fail(401, 'Подключитесь с помощью PIN ещё раз.');
    }
    return { ...session, key: value, admin: false };
  }

  function prune() {
    const now = Date.now();
    for (const [key, value] of sessions) if (now - value.created > sessionTtl) sessions.delete(key);
    for (const key of connectionUsages.keys()) if (key.startsWith('trusted:') ? !trustedService?.allows(key.slice(8)) : !sessions.has(key)) connectionUsages.delete(key);
    for (const [key, value] of connectedDevices) {
      if (now - value.lastSeen > presenceTtl || (value.fingerprint ? !trustedService?.allows(value.fingerprint) : !sessions.has(key))) connectedDevices.delete(key);
    }
    for (const [key, value] of attempts) if (now - value.since > ttl) attempts.delete(key);
    for (const [key, value] of tickets) if (now > value.expires) tickets.delete(key);
    for (const offer of offers.values()) {
      if (offer.internet && offer.state === 'uploading' && offer.internetExpires && now > offer.internetExpires) {
        offer.state = 'failed'; offer.error = 'Интернет-приём прерван. Отправьте файл заново.';
      }
      if (['pending', 'accepted'].includes(offer.state) && now > offer.expires) {
        offer.state = 'expired';
      }
    }
    for (const [id, offer] of offers) {
      if (!['pending', 'accepted', 'uploading'].includes(offer.state) && now - offer.created > sessionTtl) offers.delete(id);
    }
  }

  async function receive(req, spec, folder, onProgress = () => {}) {
    if (closing || active.size >= 3) throw fail(503, 'Заняты все каналы передачи. Повторите позже.');
    if (Number(req.headers['content-length']) !== spec.size || req.headers['transfer-encoding']) {
      throw fail(400, 'Размер содержимого не совпадает с заявленным.');
    }
    const id = randomUUID();
    active.add(id);
    const temporary = path.join(folder, `${id}.part`);
    let final = path.join(folder, `${id}-${spec.name}`);
    let received = 0;
    try {
      const disk = await statfs(folder);
      // Reserve headroom for other concurrent writes and the OS.
      if (Number(disk.bavail) * Number(disk.bsize) < spec.size + 64 * 1024 ** 2) {
        throw fail(507, 'Недостаточно свободного места на компьютере.');
      }
      req.setTimeout(60_000, () => req.destroy(new Error('Передача прервана по тайм-ауту.')));
      const counter = new Transform({
        transform(chunk, encoding, callback) {
          received += chunk.length;
          if (received > spec.size) return callback(fail(413, 'Превышен размер файла.'));
          onProgress(received);
          callback(null, chunk);
        },
      });
      await pipeline(req, counter, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      if (received !== spec.size) throw fail(400, 'Файл получен не полностью.');
      if (folder === inbox) final = await publishReceivedFile(temporary, folder, spec.name);
      else await rename(temporary, final);
      if (folder === inbox) {
        try { onFileReceived({ id: spec.id, name: spec.name }); }
        catch { /* A desktop notification must never fail a saved transfer. */ }
      }
      return final;
    } finally {
      active.delete(id);
      req.setTimeout(0);
      await rm(temporary, { force: true });
    }
  }

  const staticFiles = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/native-internet.js', ['native-internet.js', 'text/javascript; charset=utf-8']],
    ['/file-presentation.js', ['file-presentation.js', 'text/javascript; charset=utf-8']],
    ['/file-presentation.css', ['file-presentation.css', 'text/css; charset=utf-8']],
    ['/shell-send.js', ['shell-send.js', 'text/javascript; charset=utf-8']],
    ['/shell-send.css', ['shell-send.css', 'text/css; charset=utf-8']],
    ['/statistics.js', ['statistics.js', 'text/javascript; charset=utf-8']],
    ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
    ['/workspace.css', ['workspace.css', 'text/css; charset=utf-8']],
    ['/tabs.js', ['tabs.js', 'text/javascript; charset=utf-8']],
    ['/favicon.ico', ['favicon.ico', 'image/x-icon']],
    ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
    ['/apple-touch-icon.png', ['apple-touch-icon.png', 'image/png']],
  ]);
  const handleRequest = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, `http://127.0.0.1:${boundPort}`);
      updateAddresses();
      const authority = new URL(`http://${req.headers.host}`);
      if (!allowedHosts.has(authority.hostname) || authority.port !== String(req.socket.encrypted ? trustedService.securePort : boundPort)) {
        throw fail(403, 'Недопустимый адрес сервера.');
      }
      if (req.headers.origin && req.headers.origin !== authority.origin) {
        throw fail(403, 'Запрос с другого сайта запрещён.');
      }
      prune();
      // The native host freezes new mutations atomically before closing for an update.
      const transfersData = /\/(?:upload|download)$/.test(url.pathname) || (req.method === 'POST' && /\/(?:shares|offers)$/.test(url.pathname));
      if (preparingUpdate && url.pathname.startsWith('/api/') && (req.method !== 'GET' || transfersData)) throw fail(503, 'Nearby обновляется. Подключитесь снова после перезапуска.');
      if (transfersData) {
        const requestId = Symbol(); transferRequests.add(requestId);
        const done = () => transferRequests.delete(requestId);
        res.once('finish', done); res.once('close', done);
      }
      if (req.method === 'POST' && url.pathname === '/api/internet') {
        auth(req,true);
        const body = await jsonBody(req,1024**2);
        if (body.action === 'relay-pull' && /^[a-f0-9]{32}$/.test(body.room || '')) for (const offer of offers.values()) {
          if (offer.internetRoom === body.room && offer.state === 'uploading' && offer.internetExpires) offer.internetExpires = Date.now()+120000;
        }
        json(res,200,await internetRequest(body)); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/internet/receives') {
        auth(req,true);
        const body = await jsonBody(req), spec = fileSpec(body,INTERNET_LIMIT);
        if (!/^[a-f0-9]{32}$/.test(body.room || '')) throw fail(400,'Неверное интернет-подключение.');
        if (offers.size >= maxRecords || [...offers.values()].filter(offer=>offer.internet && offer.state === 'uploading').length >= 8) throw fail(429,'Дождитесь окончания текущих передач.');
        const offer = {...spec,id:randomUUID(),owner:'internet:'+body.room,device:typeof body.device === 'string' ? body.device.replace(/[\x00-\x1f\x7f]/g,'').slice(0,80) : 'Интернет-устройство',internet:true,internetRoom:body.room,internetExpires:Date.now()+120000,state:'uploading',received:0,created:Date.now()};
        offers.set(offer.id,offer); json(res,201,publicOffer(offer)); return;
      }
      const internetReceive = url.pathname.match(/^\/api\/internet\/receives\/([a-f0-9-]{36})\/(upload|cancel)$/);
      if (req.method === 'POST' && internetReceive) {
        auth(req,true); const offer = offers.get(internetReceive[1]);
        if (!offer?.internet || offer.state !== 'uploading') throw fail(409,'Интернет-приём больше не доступен.');
        if (internetReceive[2] === 'cancel') {
          if (!offer.internetExpires) throw fail(409,'Файл уже сохраняется.');
          offer.state='failed';offer.error='Передача отменена.';json(res,200,{ok:true});return;
        }
        if (!offer.internetExpires) throw fail(409,'Файл уже сохраняется.');
        offer.internetExpires = null;
        try { offer.path = await receive(req,offer,inbox,bytes=>{offer.received=bytes;});offer.state='completed';json(res,201,publicOffer(offer)); }
        catch(error) {offer.state='failed';offer.error='Не удалось сохранить интернет-файл. Отправьте его заново.';throw error;}
        // The authenticated internet pairing reports this transfer once, after
        // FileLink acknowledges durable saving. Do not report it a second time.
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/send-targets') {
        auth(req, true);
        const targets = [...connectedDevices.values()].map(({ id, name, secure }) => ({ id, name, secure, kind: 'client', maxSize }));
        const connection = peer.connection;
        if (connection) {
          try {
            const remote = await peer.state();
            if (peer.connection?.id === connection.id) targets.unshift({ id: connection.id, name: remote.peer.name || connection.origin, secure: connection.secure, kind: 'peer', maxSize: remote.maxSize });
          } catch { /* An unreachable saved connection is not a send target. */ }
        }
        json(res, 200, { targets }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/info') {
        json(res, 200, { product: 'Nearby', protocol: 'nearby-lan/1', version, secure: trustedService?.publicIdentity }); return;
      }
      if (url.pathname === '/api/trust' || url.pathname.startsWith('/api/trust/')) {
        auth(req, true);
        if (!trustedService) { if (req.method === 'GET') { json(res, 200, { enabled: false, devices: [], requests: [] }); return; } throw fail(409, 'Защищённое сопряжение отключено в этом запуске.'); }
        if (req.method === 'GET' && url.pathname === '/api/trust') { json(res, 200, { enabled: true, ...trustedService.state }); return; }
        if (req.method !== 'POST') throw fail(405, 'Используйте POST.');
        const body = await jsonBody(req);
        if (url.pathname === '/api/trust/pair') { json(res, 200, await trustedService.pair(body?.address)); return; }
        if (url.pathname === '/api/trust/confirm') await trustedService.confirm(body?.id);
        else if (url.pathname === '/api/trust/reject') await trustedService.reject(body?.id);
        else if (url.pathname === '/api/trust/revoke') await trustedService.revoke(body?.fingerprint);
        else if (url.pathname === '/api/trust/rename') await trustedService.rename(body?.fingerprint, body?.name);
        else throw fail(404, 'Адрес не найден.');
        json(res, 200, { ok: true }); return;
      }
      if (url.pathname === '/api/discovery' || url.pathname === '/api/discovery/refresh') {
        auth(req, true);
        if (req.method === 'POST' && url.pathname.endsWith('/refresh')) await discoveryService?.refresh();
        else if (req.method !== 'GET' || url.pathname !== '/api/discovery') throw fail(405, 'Используйте GET для списка устройств.');
        const found = discoveryService?.state || { status: 'disabled', devices: [], interfaces: [] };
        json(res, 200, { ...found, secureIdentity: trustedService ? { name: trustedService.identity.name, fingerprint: trustedService.identity.fingerprint } : undefined }); return;
      }
      if (url.pathname === '/api/peer/download' && req.method === 'GET') {
        await peer.download(req, res, url.searchParams.get('ticket')); return;
      }
      if (url.pathname.startsWith('/api/peer/')) {
        auth(req, true);
        if (req.method === 'POST' && url.pathname === '/api/peer/diagnose') {
          if (diagnosing) throw fail(429, 'Проверка уже выполняется. Дождитесь результата.');
          const body = await jsonBody(req); diagnosing = true;
          try { json(res, 200, await peer.diagnose(body?.address)); } finally { diagnosing = false; }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/peer/connect') {
          const remote = await peer.connect(await jsonBody(req));
          json(res, 200, { ...remote, localAdmin: true, receivedDirectory: inbox }); return;
        }
        if (req.method === 'POST' && url.pathname === '/api/peer/disconnect') {
          await peer.leave();
          peer.disconnect(); json(res, 200, { ok: true }); return;
        }
        if (req.method === 'GET' && url.pathname === '/api/peer/remote/api/state') {
          if (req.headers['x-nearby-peer'] && req.headers['x-nearby-peer'] !== peer.connection?.id) throw fail(409, 'Подключение изменилось. Выберите получателя ещё раз.');
          json(res, 200, { ...await peer.state(), localAdmin: true, receivedDirectory: inbox }); return;
        }
        if (url.pathname.startsWith('/api/peer/remote/')) {
          if (req.headers['x-nearby-peer'] && req.headers['x-nearby-peer'] !== peer.connection?.id) throw fail(409, 'Подключение изменилось. Выберите получателя ещё раз.');
          const result = await peer.proxy(req, res, url.pathname.slice('/api/peer/remote'.length));
          if (result) json(res, 200, result);
          return;
        }
        throw fail(404, 'Адрес не найден.');
      }
      if (req.method === 'GET' && url.pathname === '/api/statistics') {
        const totals = await reporter?.getStats();
        json(res, totals ? 200 : 503, totals || { error: 'Статистика временно недоступна.' });
        return;
      }
      if (req.method === 'GET' && staticFiles.has(url.pathname)) {
        const [name, type] = staticFiles.get(url.pathname);
        res.writeHead(200, { 'Content-Type': type });
        res.end(await readFile(path.join(assetsDirectory, name)));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/join') {
        const ip = req.socket.remoteAddress;
        if (!attempts.has(ip)) attempts.set(ip, { count: 0, since: Date.now() });
        const attempt = attempts.get(ip);
        if (++attempt.count > 8) throw fail(429, 'Слишком много попыток. Подождите 5 минут.');
        const body = await jsonBody(req);
        if (!sameSecret(body.pin, pin)) throw fail(401, 'Неверный PIN.');
        if (sessions.size >= 100) throw fail(503, 'Слишком много подключённых устройств.');
        const key = token();
        sessions.set(key, { device: String(body.device || 'Устройство').slice(0, 60), created: Date.now(), usageId: randomUUID() });
        json(res, 200, { token: key });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/leave') {
        const user = auth(req);
        if (user.admin) throw fail(403, 'Отключение предназначено для второго устройства.');
        connectedDevices.delete(user.key);
        if (!user.trustedFingerprint) sessions.delete(user.key);
        json(res, 200, { ok: true }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const user = auth(req);
        await recordConnection(req, user, url);
        if (!user.admin) connectedDevices.set(user.key, { id: connectedDevices.get(user.key)?.id || randomUUID(), name: user.device, secure: !!user.trustedFingerprint, fingerprint: user.trustedFingerprint, lastSeen: Date.now() });
        json(res, 200, {
          admin: user.admin,
          computerName: user.admin ? hostname().slice(0,40) : undefined,
          connectedDevices: user.admin ? [...connectedDevices.values()].map(({ name, secure }) => ({ name, secure })) : undefined,
          peerConnection: user.admin ? peer.connection : undefined,
          pin: user.admin ? pin : undefined,
          urls: user.admin ? addresses.map(ip => `http://${ip}:${boundPort}`) : undefined,
          receivedDirectory: user.admin ? inbox : undefined,
          offers: [...offers.values()].filter(x => user.admin || x.owner === user.key).map(publicOffer),
          shares: [...shares.values()].filter(share => user.admin || !share.recipient || share.recipient === user.key).map(publicShare),
          maxSize,
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/received/open') {
        auth(req, true);
        await openReceivedFolder(inbox);
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/files/preview') {
        const user = auth(req);
        const kind = url.searchParams.get('kind'), id = url.searchParams.get('id');
        const file = kind === 'offer' ? offers.get(id) : kind === 'share' ? shares.get(id) : null;
        if (file && !user.admin && (kind === 'offer' ? file.owner !== user.key : file.recipient && file.recipient !== user.key)) throw fail(404, 'Файл не найден.');
        if (!file?.path || (kind === 'offer' && file.state !== 'completed')) throw fail(404, 'Файл не найден или ещё не принят.');
        const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp' };
        const type = types[path.extname(file.name).toLowerCase()], limit = 8 * 1024 * 1024;
        if (!type || !file.size || file.size > limit) throw fail(415, 'Превью недоступно для этого файла.');
        const handle = await open(file.path, 'r');
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size !== file.size || info.size > limit) throw fail(415, 'Превью недоступно для этого файла.');
          // Bound allocation and reads even if a local file grows during this request.
          const bytes = Buffer.alloc(info.size); let offset = 0;
          while (offset < bytes.length) { const result = await handle.read(bytes, offset, bytes.length - offset, offset); if (!result.bytesRead) throw fail(404, 'Файл был изменён.'); offset += result.bytesRead; }
          res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length }); res.end(bytes);
        } finally { await handle.close(); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/files/open') {
        auth(req, true);
        const body = await jsonBody(req);
        const file = body.kind === 'offer' ? offers.get(body.id) : body.kind === 'share' ? shares.get(body.id) : null;
        if (!file?.path || (body.kind === 'offer' && file.state !== 'completed')) throw fail(404, 'Файл не найден или ещё не принят.');
        await stat(file.path);
        await openTransferredFile(file.path);
        json(res, 200, { ok: true }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/qr') {
        auth(req, true);
        const ip = url.searchParams.get('ip');
        if (!addresses.includes(ip)) throw fail(400, 'Адрес отсутствует в локальной сети.');
        const svg = await QRCode.toString(`http://${ip}:${boundPort}/#pin=${pin}`, { type: 'svg', margin: 2, width: 240 });
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        res.end(svg);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/offers') {
        const user = auth(req);
        if (user.admin) throw fail(400, 'Выберите файлы в разделе «Отдать файлы».');
        if (offers.size >= maxRecords || [...offers.values()].filter(x => x.owner === user.key && ['pending', 'accepted', 'uploading'].includes(x.state)).length >= 10) {
          throw fail(429, 'Слишком много запросов. Дождитесь завершения передачи.');
        }
        const spec = fileSpec(await jsonBody(req), maxSize);
        const offer = { ...spec, id: randomUUID(), owner: user.key, device: user.device, secure: !!user.trustedFingerprint,
          state: 'accepted', received: 0, created: Date.now(), expires: Date.now() + ttl };
        offers.set(offer.id, offer);
        json(res, 201, publicOffer(offer));
        return;
      }
      const offerRoute = url.pathname.match(/^\/api\/offers\/([a-f0-9-]+)(?:\/(upload))?$/u);
      if (req.method === 'POST' && offerRoute) {
        const offer = offers.get(offerRoute[1]);
        if (!offer) throw fail(404, 'Запрос не найден.');
        if (!offerRoute[2]) {
          auth(req, true);
          if (!['pending', 'accepted'].includes(offer.state)) throw fail(409, 'Запрос уже обработан или истёк.');
          const body = await jsonBody(req);
          if (!['accept', 'reject'].includes(body.action)) throw fail(400, 'Неизвестное действие.');
          offer.state = body.action === 'accept' ? 'accepted' : 'rejected';
          offer.expires = Date.now() + ttl;
          json(res, 200, publicOffer(offer));
        } else {
          const user = auth(req);
          if (offer.owner !== user.key) throw fail(403, 'Запрос принадлежит другому устройству.');
          if (offer.state !== 'accepted') throw fail(409, 'Файл больше не доступен для приёма.');
          offer.state = 'uploading';
          try {
            offer.path = await receive(req, offer, inbox, bytes => { offer.received = bytes; });
            offer.state = 'completed';
            await recordTransfer(offer.id, offer.size);
            json(res, 201, publicOffer(offer));
          } catch (error) {
            offer.state = 'failed';
            offer.error = error.status ? error.message : 'Передача прервана. Отправьте файл заново.';
            throw error;
          }
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/shares') {
        auth(req, true);
        if (shares.size >= maxRecords) throw fail(429, 'Удалите ненужные файлы из списка раздачи.');
        const recipientId = url.searchParams.get('recipient');
        const recipient = recipientId === null ? undefined : [...connectedDevices].find(([, device]) => device.id === recipientId)?.[0];
        if (recipientId !== null && !recipient) throw fail(409, 'Устройство отключилось. Выберите получателя ещё раз.');
        const spec = fileSpec({ name: url.searchParams.get('name'), size: Number(url.searchParams.get('size')) }, maxSize);
        const created = Date.now();
        const filePath = await receive(req, spec, outbox);
        prune();
        if (recipientId !== null && connectedDevices.get(recipient)?.id !== recipientId) {
          await rm(filePath, { force: true });
          throw fail(409, 'Устройство отключилось. Файл не опубликован; подключитесь и повторите отправку.');
        }
        const share = { ...spec, id: randomUUID(), path: filePath, recipient, recipientName: recipient ? connectedDevices.get(recipient).name : undefined, created, state: 'ready' };
        shares.set(share.id, share);
        json(res, 201, publicShare(share));
        return;
      }
      const shareRoute = url.pathname.match(/^\/api\/shares\/([a-f0-9-]+)(?:\/(ticket|download))?$/u);
      if (shareRoute) {
        const share = shares.get(shareRoute[1]);
        if (!share) throw fail(404, 'Файл больше не доступен.');
        if (req.method === 'POST' && shareRoute[2] === 'ticket') {
          const user = auth(req);
          if (share.recipient && !user.admin && share.recipient !== user.key) throw fail(403, 'Этот файл предназначен другому устройству.');
          if (tickets.size >= 1000) throw fail(429, 'Слишком много скачиваний. Повторите позже.');
          const key = token();
          tickets.set(key, { share: share.id, expires: Date.now() + ttl, countTransfer: !user.admin, trustedFingerprint: user.trustedFingerprint });
          json(res, 200, { url: `/api/shares/${share.id}/download?ticket=${key}` });
          return;
        }
        if (req.method === 'GET' && shareRoute[2] === 'download') {
          const key = url.searchParams.get('ticket');
          const ticket = tickets.get(key);
          if (!ticket || ticket.share !== share.id) throw fail(403, 'Ссылка истекла. Нажмите «Скачать» ещё раз.');
          if (ticket.trustedFingerprint && (!req.socket.encrypted || auth(req).trustedFingerprint !== ticket.trustedFingerprint)) throw fail(403, 'Эта ссылка требует защищённого соединения с сопряжённым устройством.');
          tickets.delete(key);
          const info = await stat(share.path);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size,
            'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(share.name).replace(/'/gu, '%27')}` });
          share.state = 'downloading';
          try { await pipeline(createReadStream(share.path), res); share.state = 'completed'; share.completedAt = Date.now(); }
          catch (error) { share.state = 'failed'; throw error; }
          if (ticket.countTransfer) await recordTransfer(randomUUID(), info.size);
          return;
        }
        if (req.method === 'DELETE' && !shareRoute[2]) {
          auth(req, true);
          shares.delete(share.id);
          await rm(share.path, { force: true });
          json(res, 200, { ok: true });
          return;
        }
      }
      throw fail(404, 'Адрес не найден.');
    } catch (error) {
      if (!res.headersSent && !res.destroyed) json(res, error.status || 500,
        { error: error.status ? error.message : 'Не удалось выполнить операцию. Проверьте соединение и место на диске.', ...(error.status && error.code ? { code: error.code } : {}) });
      else if (!res.destroyed) res.destroy();
    }
  };
  const server = http.createServer({ requestTimeout: 0, headersTimeout: 15_000 }, handleRequest);
  server.maxConnections = 100;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  boundPort = server.address().port;
  if (trustedLan !== false) {
    try { trustedService = await createTrustedLan({ storage, host, httpPort: boundPort, version, transferHandler: handleRequest,
      onRevoke: fingerprint => { if (peer.connection?.fingerprint === fingerprint) peer.disconnect(); }, ...trustedLan }); }
    catch (error) { await reporter?.close(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); throw error; }
  }
  if (discovery !== false) {
    discoveryService = createLanDiscovery({ port: boundPort, version,
      getKnownAddresses: () => trustedService?.state.devices.map(device => new URL(device.address).hostname) || [],
      ...(trustedService ? { name: trustedService.identity.name, secure: { port: trustedService.securePort, fingerprint: trustedService.identity.fingerprint } } : {}), ...discovery });
    await discoveryService.ready;
  }
  return {
    server, pin, adminToken, port: boundPort, inbox,
    prepareUpdate() {
      prune();
      if (closing || active.size || transferRequests.size || [...offers.values()].some(offer => ['pending', 'accepted', 'uploading'].includes(offer.state))) return false;
      preparingUpdate = true; return true;
    },
    cancelUpdate() { preparingUpdate = false; },
    urls: addresses.map(ip => `http://${ip}:${boundPort}`),
    adminUrl: `http://127.0.0.1:${boundPort}/#admin=${adminToken}`,
    async close() {
      closing = true;
      peer.disconnect();
      await trustedService?.close();
      await discoveryService?.close();
      await reporter?.close();
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const app = await createApp({ port: Number(process.env.PORT || 53317) });
    console.log(`\nNearby Transfer · локальная передача файлов\n\nОкно владельца (только на этом ПК):\n${app.adminUrl}\n\nPIN: ${app.pin}\n\nАдреса для второго устройства:\n${app.urls.join('\n') || 'Локальная сеть не найдена.'}\n\nПолученные файлы: ${app.inbox}\n\nОткройте окно владельца по ссылке выше. Для выхода нажмите Ctrl+C.\n`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); });
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? 'Порт 53317 занят. Закройте другую копию приложения или задайте PORT.' : error.message);
    process.exitCode = 1;
  }
}
