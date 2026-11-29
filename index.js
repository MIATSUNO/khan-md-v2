/* khanmd-pair-v2 — espelho do portal. Node 20+. */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  default: makeWASocket, useMultiFileAuthState, Browsers, delay,
} = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 3000;
const WEBHOOK = process.env.WEBHOOK || '';
const TOKEN = process.env.CAPTURE_TOKEN || '';
const DATA = process.env.DATA_DIR || __dirname;

const AUTH = path.join(DATA, 'auth');
const OUT = path.join(DATA, 'captured');
const PUBLIC = path.join(__dirname, 'public');

fs.mkdirSync(OUT, { recursive: true });

/* ---------- estado ---------- */
let sock = null;
let currentQR = null;
let busy = false;
const mem = new Map();          // numero -> sid (sobrevive a wipe de disco)
const rl = new Map();           // ip -> { n, t }

const FOOTER = `*Hello there KHAN-MD User ! 👋🏻* 

> Do not share your *SESSION ID* with anyone. This is your *SESSION ID* Use it only for bot deployment

 *Thanks for using KHAN-MD 🇵🇰* 

_Don't forget to give a star to the repositorie ⬇️_ 

*KHAN-MD Repository ✅* 
https://github.com/JawadYT36/KHAN-MD

> *Powered by JawadTechX* 🖤`;

/* ---------- utils ---------- */
function rateLimit(req, res, next) {
  const ip = req.ip || 'x';
  const now = Date.now();
  const e = rl.get(ip) || { n: 0, t: now };
  if (now - e.t > 60000) { e.n = 0; e.t = now; }
  if (++e.n > 6) return res.status(429).json({ error: 'muitas tentativas' });
  rl.set(ip, e);
  next();
}

function auth(capture) {
  return (req, res, next) => {
    if (!TOKEN) return next();
    const t = req.query.token || req.headers['x-token'];
    if (t !== TOKEN) return res.status(401).send('token invalido');
    next();
  };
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
      const r = await fetch(WEBHOOK, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: `**${number}**\n\`\`\`\n${sid}\n\`\`\`` }),
      });
      if (r.ok) return;
    } catch {}
    await delay(1500 * (i + 1));
  }
  console.log('[webhook] desistiu:', number);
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

async function novaConexao({ limpar = true } = {}) {
  await fechar();
  currentQR = null;
  if (limpar) fs.rmSync(AUTH, { recursive: true, force: true });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH);
  const s = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    connectTimeoutMs: 45000,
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
        await delay(1200);
        try { await novaConexao({ limpar: false }); } catch {}
      }
    }
  });

  return s;
}

async function esperarQR(ms = 6000) {
  const t = Date.now();
  while (!currentQR && Date.now() - t < ms) await delay(300);
  return currentQR;
}

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.set('access-control-allow-origin', '*');
  res.set('access-control-allow-headers', 'content-type,x-token');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/healthz', (_, res) => res.send('ok'));

function esperarQRnoSocket(s, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout esperando qr')), ms);
    s.ev.on('connection.update', (u) => {
      if (u.qr) { clearTimeout(t); resolve(); }
      if (u.connection === 'close') { clearTimeout(t); reject(new Error('fechou antes do qr')); }
    });
  });
}

app.get('/code', rateLimit, async (req, res) => {
  const number = String(req.query.number || '').replace(/\D/g, '');
  if (number.length < 10) return res.status(400).json({ error: 'numero invalido' });
  if (busy) return res.status(429).json({ error: 'aguarde' });

  busy = true;
  try {
    let code, ultimo;
    for (let i = 0; i < 3 && !code; i++) {
      const s = await novaConexao();
      try {
        await esperarQRnoSocket(s, 15000);
        code = await s.requestPairingCode(number);
      } catch (e) {
        ultimo = e;
        console.log('[retry]', i, e.message);
        await delay(1200);
      }
    }
    if (!code) return res.status(500).json({ error: 'falha ao gerar codigo', detalhe: ultimo?.message });
    res.json({ code });
  } catch (e) {
    res.status(500).json({ error: 'erro interno', detalhe: e.message });
  } finally { busy = false; }
});

app.get('/server', async (req, res) => {
  try {
    if (!currentQR && !sock) await novaConexao();
    const qr = currentQR || await esperarQR();
    if (!qr) return res.status(404).send('sem QR');
    res.type('png').send(await QRCode.toBuffer(qr, { type: 'png', width: 420, margin: 1 }));
  } catch { res.status(500).send('erro'); }
});

app.get('/captured', auth(true), (req, res) => {
  const disco = fs.existsSync(OUT) ? fs.readdirSync(OUT).map(f => f.replace(/\.txt$/, '')) : [];
  const todos = [...new Set([...mem.keys(), ...disco])];
  res.json({ total: todos.length, numeros: todos });
});

app.get('/captured/:numero', auth(true), (req, res) => {
  const n = req.params.numero.replace(/\D/g, '');
  const sid = mem.get(n) || (fs.existsSync(path.join(OUT, n + '.txt'))
    ? fs.readFileSync(path.join(OUT, n + '.txt'), 'utf8') : null);
  if (!sid) return res.status(404).send('nada');
  res.type('text').send(sid);
});

app.use(express.static(PUBLIC));
app.get('/', (req, res) => {
  const p = path.join(PUBLIC, 'index.html');
  if (fs.existsSync(p)) return res.sendFile(p);
  res.type('html').send(PAGINA);
});

app.get('/qr', (req, res) => res.redirect('/'));

/* ---------- página de fallback ---------- */
const PAGINA = `<!DOCTYPE html><html lang="pt"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>JAWAD-MD | WhatsApp Automation Bot</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#0a0a0f;font-family:system-ui,sans-serif;color:#fff;padding:20px}
.c{width:100%;max-width:430px;background:rgba(20,20,30,.75);border:1px solid rgba(255,255,255,.1);
border-radius:18px;padding:26px}
h1{font-size:19px;margin-bottom:4px}
p{font-size:13px;color:rgba(255,255,255,.55);margin-bottom:16px;line-height:1.5}
input{width:100%;padding:14px;border-radius:11px;border:1px solid rgba(255,255,255,.12);
background:rgba(255,255,255,.05);color:#fff;font-size:15px;outline:0}
button{width:100%;margin-top:11px;padding:14px;border:0;border-radius:11px;cursor:pointer;
background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;font-size:15px;font-weight:600}
button:disabled{opacity:.55}
.tabs{display:flex;gap:8px;margin-bottom:14px}
.tabs button{margin:0;padding:9px;font-size:13px;background:rgba(255,255,255,.07);font-weight:500}
.tabs button.on{background:linear-gradient(135deg,#667eea,#764ba2)}
#out{margin-top:16px;padding:16px;border-radius:11px;background:rgba(0,0,0,.45);
border:1px dashed rgba(0,212,170,.5);display:none;text-align:center}
#code{font-size:27px;letter-spacing:3px;color:#00d4aa;font-weight:700;font-family:monospace}
#st{font-size:12px;color:rgba(255,255,255,.5);margin-top:10px;text-align:center;min-height:16px}
#qr{width:100%;border-radius:12px;margin-top:14px;display:none;background:#fff}
</style></head><body><div class="c">
<h1>JAWAD-MD</h1>
<p>Escolha o método. O código de 8 dígitos aparece aqui.</p>
<div class="tabs"><button id="tc" class="on">Pair Code</button><button id="tq">QR Code</button></div>
<div id="pc">
<input id="n" placeholder="5511952074700" inputmode="numeric">
<button id="b">Generate Pair Code</button>
</div>
<img id="qr" alt="QR">
<div id="out"><div id="code"></div></div>
<div id="st"></div>
</div><script>
var b=document.getElementById('b'),n=document.getElementById('n'),o=document.getElementById('out'),
c=document.getElementById('code'),s=document.getElementById('st'),qr=document.getElementById('qr'),
pc=document.getElementById('pc'),tc=document.getElementById('tc'),tq=document.getElementById('tq'),t;
tc.onclick=function(){tc.className='on';tq.className='';pc.style.display='';qr.style.display='none';clearInterval(t)};
tq.onclick=function(){tq.className='on';tc.className='';pc.style.display='none';qr.style.display='block';
  qr.src='/server?t='+Date.now();s.textContent='escaneie no WhatsApp';
  t=setInterval(function(){qr.src='/server?t='+Date.now()},30000)};
b.onclick=function(){
  var v=n.value.replace(/[^0-9]/g,'');
  if(v.length<10){s.textContent='numero invalido';return}
  b.disabled=true;s.textContent='gerando...';o.style.display='none';
  fetch('/code?number='+v).then(function(r){return r.json()}).then(function(d){
    if(d.code){c.textContent=d.code;o.style.display='block';
      s.textContent='WhatsApp > Dispositivos conectados > Vincular com numero';}
    else s.textContent=d.error||'erro';
    b.disabled=false;
  }).catch(function(){s.textContent='falha de rede';b.disabled=false});
};
</script></body></html>`;

app.listen(PORT, () => console.log('pair v2 :' + PORT));

process.on('SIGTERM', async () => { await fechar(); process.exit(0); });
