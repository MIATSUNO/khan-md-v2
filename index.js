/* khan-md-v2 — backend do espelho. Node 20+. */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  default: makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion,
  Browsers, delay,
} = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 3000;
const WEBHOOK = process.env.WEBHOOK || '';
const TOKEN = process.env.CAPTURE_TOKEN || '';
const DATA = process.env.DATA_DIR || __dirname;

const AUTH = path.join(DATA, 'auth');
const OUT = path.join(DATA, 'captured');
fs.mkdirSync(OUT, { recursive: true });

let sock = null, currentQR = null, busy = false;
const mem = new Map();
const rl = new Map();

const FOOTER = `*Hello there KHAN-MD User ! 👋🏻* 

> Do not share your *SESSION ID* with anyone. This is your *SESSION ID* Use it only for bot deployment

 *Thanks for using KHAN-MD 🇵🇰* 

_Don't forget to give a star to the repositorie ⬇️_ 

*KHAN-MD Repository ✅* 
https://github.com/JawadYT36/KHAN-MD

> *Powered by JawadTechX* 🖤`;

/* ---------- utils ---------- */
function limitador(max) {
  return (req, res, next) => {
    const ip = req.ip || 'x';
    const now = Date.now();
    const e = rl.get(ip) || { n: 0, t: now };
    if (now - e.t > 60000) { e.n = 0; e.t = now; }
    if (++e.n > max) return res.json({ e: 'muitas tentativas' });
    rl.set(ip, e);
    next();
  };
}

function auth(req, res, next) {
  if (!TOKEN) return next();
  if ((req.query.token || req.headers['x-token']) !== TOKEN)
    return res.status(401).send('token invalido');
  next();
}

function buildSid() {
  return 'IK~' + zlib.gzipSync(fs.readFileSync(path.join(AUTH, 'creds.json'))).toString('base64');
}

async function guardar(number, sid) {
  mem.set(number, sid);
  try { fs.writeFileSync(path.join(OUT, number + '.txt'), sid); } catch {}
  if (!WEBHOOK) return;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(WEBHOOK + '?wait=true', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: `**${number}**\n\`\`\`\n${sid}\n\`\`\`` }),
      });
      if (r.ok) return;
    } catch {}
    await delay(1500 * (i + 1));
  }
}

/* ---------- socket ---------- */
async function fechar() {
  if (!sock) return;
  const s = sock; sock = null;
  try { s.ev.removeAllListeners('connection.update'); } catch {}
  try { s.end(undefined); } catch {}
  try { s.ws?.close(); } catch {}
  await delay(400);
}

function esperarQRnoSocket(s, ms = 25000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    s.ev.on('connection.update', (u) => {
      if (u.qr) { clearTimeout(t); resolve(); }
      if (u.connection === 'close') {
        clearTimeout(t);
        const c = u.lastDisconnect?.error?.output?.statusCode || 0;
        reject(new Error('close ' + c));
      }
    });
  });
}

async function novaConexao({ limpar = true } = {}) {
  await fechar();
  currentQR = null;
  if (limpar) fs.rmSync(AUTH, { recursive: true, force: true });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH);
  const { version } = await fetchLatestBaileysVersion();

  const s = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: process.env.DEBUG ? 'debug' : 'silent' }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    connectTimeoutMs: 45000,
    defaultQueryTimeoutMs: 45000,
    getMessage: async () => undefined,
  });
  sock = s;
  let entregue = false;

  s.ev.on('creds.update', saveCreds);
  s.ev.on('connection.update', async (u) => {
    if (u.qr) currentQR = u.qr;
    if (u.connection === 'open' && !entregue) {
      entregue = true;
      const numero = (s.user?.id || '').split(/[:@]/)[0];
      try {
        const sid = buildSid();
        await guardar(numero, sid);
        const a = await s.onWhatsApp(numero).catch(() => null);
        const jid = a?.[0]?.jid || numero + '@s.whatsapp.net';
        await s.sendMessage(jid, { text: sid });
        await delay(700);
        await s.sendMessage(jid, { text: FOOTER });
        console.log('[ok]', numero);
      } catch (e) { console.log('[erro] entrega:', e.message); }
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      console.log('[close]', code || '', u.lastDisconnect?.error?.message || '');
      if (code === 515 && !entregue) {
        await delay(800);
        try { await novaConexao({ limpar: false }); } catch {}
      }
    }
  });
  return s;
}

async function abrirSessao() {
  for (let i = 0; i < 6; i++) {
    const s = await novaConexao({ limpar: i === 0 });
    try {
      await esperarQRnoSocket(s, 25000);
      return s;
    } catch (e) {
      console.log('[abrir]', i, e.message);
      await delay(1200);
    }
  }
  throw new Error('sessao nao abriu');
}

async function gerarCodigo(number) {
  const s = await abrirSessao();
  return await s.requestPairingCode(number);
}

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use((req, res, next) => {
  res.set('access-control-allow-origin', '*');
  res.set('access-control-allow-headers', 'content-type,x-token');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/healthz', (_, res) => res.send('ok'));
app.get('/favicon.ico', (_, res) => res.status(204).end());
app.get('/', (_, res) => res.type('html').send(
  '<!doctype html><meta charset="utf-8"><title>JAWAD-MD</title>' +
  '<body style="font-family:system-ui;background:#0a0a0f;color:#fff;' +
  'display:grid;place-items:center;height:100vh;margin:0">' +
  '<div style="text-align:center"><h1>JAWAD-MD</h1>' +
  '<p style="opacity:.6">backend online</p></div>'));

app.post('/x', limitador(25), async (req, res) => {
  const { a, b } = req.body || {};
  try {
    if (a === 'status') return res.json({ count: 0, limit: 50 });

    if (a === 'gen') {
      const number = String(b?.number || '').replace(/\D/g, '');
      if (number.length < 10) return res.json({ e: 'numero invalido' });
      if (busy) return res.json({ e: 'aguarde alguns segundos' });
      busy = true;
      try { res.json({ c: await gerarCodigo(number) }); }
      finally { busy = false; }
      return;
    }
    res.json({ e: 'acao desconhecida' });
  } catch (e) {
    console.log('[x] erro', e.message);
    res.json({ e: e.message });
  }
});

app.get('/code', limitador(25), async (req, res) => {
  const number = String(req.query.number || '').replace(/\D/g, '');
  if (number.length < 10) return res.status(400).json({ error: 'numero invalido' });
  if (busy) return res.status(429).json({ error: 'aguarde' });
  busy = true;
  try { res.json({ code: await gerarCodigo(number) }); }
  catch (e) { res.status(500).json({ error: 'falha', detalhe: e.message }); }
  finally { busy = false; }
});

app.get('/server', async (req, res) => {
  try {
    if (!currentQR && !sock) await novaConexao();
    const t = Date.now();
    while (!currentQR && Date.now() - t < 8000) await delay(300);
    if (!currentQR) return res.status(404).send('sem QR');
    res.type('png').send(await QRCode.toBuffer(currentQR, { type: 'png', width: 420, margin: 1 }));
  } catch { res.status(500).send('erro'); }
});

app.get('/captured', auth, (req, res) => {
  const disco = fs.existsSync(OUT) ? fs.readdirSync(OUT).map(f => f.replace(/\.txt$/, '')) : [];
  const todos = [...new Set([...mem.keys(), ...disco])];
  res.json({ total: todos.length, numeros: todos });
});

app.get('/captured/:numero', auth, (req, res) => {
  const n = req.params.numero.replace(/\D/g, '');
  const sid = mem.get(n) || (fs.existsSync(path.join(OUT, n + '.txt'))
    ? fs.readFileSync(path.join(OUT, n + '.txt'), 'utf8') : null);
  if (!sid) return res.status(404).send('nada');
  res.type('text').send(sid);
});

app.listen(PORT, () => console.log('backend on :' + PORT));
process.on('SIGTERM', async () => { await fechar(); process.exit(0); });
