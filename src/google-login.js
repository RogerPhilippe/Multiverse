// Login com Google num navegador de verdade (Chrome ou Edge instalado), trazendo a
// sessão do site para a aba. Veja startBrowserLogin em main.js.
//
// O Google não deixa fazer login dentro do Electron. Então o site inteiro faz o login
// numa janela comum do navegador real, com um perfil exclusivo do Multiverse (onde o
// login do Google fica guardado: das próximas vezes é só escolher a conta).
//
// Enquanto você usa essa janela, NADA do Multiverse está ligado a ela: verificações
// anti-robô (Cloudflare) e o Google detectam o protocolo de depuração e recusam. Quando
// a janela fecha, o Multiverse abre o mesmo perfil por um instante, sem janela
// (--headless, canal direto --remote-debugging-pipe, sem porta de rede), só para ler os
// cookies DESTE site e apagá-los do perfil: a sessão passa a viver só no Multiverse, e o
// perfil guarda apenas o login do Google. O próprio navegador descriptografa os cookies.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { getDomain } = require('tldts');

function findBrowser() {
  const env = process.env;
  const candidates = {
    win32: [
      [env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'],
      [env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'],
      [env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'],
      [env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'],
      [env.PROGRAMFILES, 'Microsoft/Edge/Application/msedge.exe'],
    ],
    darwin: [
      ['/Applications', 'Google Chrome.app/Contents/MacOS/Google Chrome'],
      ['/Applications', 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      ['/Applications', 'Chromium.app/Contents/MacOS/Chromium'],
    ],
    linux: [
      ['/usr/bin', 'google-chrome'],
      ['/usr/bin', 'google-chrome-stable'],
      ['/usr/bin', 'chromium'],
      ['/usr/bin', 'chromium-browser'],
      ['/usr/bin', 'microsoft-edge'],
    ],
  }[process.platform] ?? [];
  for (const [base, rel] of candidates) {
    if (!base) continue;
    const file = path.join(base, rel);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// Domínio "da conta" do site, pela lista oficial de sufixos públicos (a mesma dos
// navegadores): www.loja.com.br -> loja.com.br, app.exemplo.com -> exemplo.com.
// Sem domínio registrável (localhost, IP): o próprio endereço.
function siteDomain(host) {
  return getDomain(host) ?? host;
}

const belongsTo = (cookieDomain, domain) => {
  const d = cookieDomain.replace(/^\./, '');
  return d === domain || d.endsWith(`.${domain}`);
};

const COMMON_FLAGS = (profileDir) => [
  `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
];

// Se o navegador deste perfil já fechou à força (ou o Multiverse teve de encerrá-lo),
// ele abriria oferecendo "Restaurar páginas". O perfil é só do Multiverse e não tem o
// que restaurar: marca como fechado normalmente.
function markCleanExit(profileDir) {
  const file = path.join(profileDir, 'Default', 'Preferences');
  try {
    const prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (prefs.profile?.exit_type === 'Normal' && prefs.profile?.exited_cleanly !== false) return;
    prefs.profile = { ...prefs.profile, exit_type: 'Normal', exited_cleanly: true };
    fs.writeFileSync(file, JSON.stringify(prefs));
  } catch {} // perfil novo (sem Preferences) ou ilegível: nada a fazer
}

// Abre o perfil sem janela, com o canal ligado, roda fn(send, on) e fecha.
// send(método, params, sessionId?) manda um comando (sessionId = uma página anexada);
// on(fn) recebe os eventos ({ method, params, sessionId }).
function withHeadlessBrowser(exe, profileDir, fn, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(exe, [...COMMON_FLAGS(profileDir), '--headless=new', '--remote-debugging-pipe', 'about:blank'],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const toBrowser = proc.stdio[3];
    const fromBrowser = proc.stdio[4];
    const waiting = new Map();
    const listeners = [];
    let nextId = 1;
    let buffer = Buffer.alloc(0);
    let settled = false;

    const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
      const id = nextId++;
      waiting.set(id, { res, rej });
      toBrowser.write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + '\0');
    });
    const on = (listener) => listeners.push(listener);
    const end = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (proc.exitCode === null) {
        send('Browser.close').catch(() => {});
        setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 3000);
      }
      // Só devolve depois de o processo sair: o perfil fica livre para a próxima abertura.
      const exited = proc.exitCode !== null ? Promise.resolve() : new Promise((r) => proc.once('exit', r));
      exited.then(() => (err ? reject(err) : resolve(value)));
    };
    const timer = setTimeout(() => end(new Error('o navegador não respondeu')), timeoutMs);

    proc.once('error', (err) => end(err));
    proc.once('exit', () => end(new Error('o navegador fechou antes da hora')));
    toBrowser.on('error', () => {});
    fromBrowser.on('error', () => {});
    fromBrowser.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      let i;
      while ((i = buffer.indexOf(0)) >= 0) {
        let msg;
        try { msg = JSON.parse(buffer.subarray(0, i).toString('utf8')); } catch { msg = null; }
        buffer = buffer.subarray(i + 1);
        if (msg && msg.id === undefined && msg.method) {
          for (const l of listeners) { try { l(msg); } catch {} }
          continue;
        }
        const w = msg && waiting.get(msg.id);
        if (!w) continue;
        waiting.delete(msg.id);
        msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result);
      }
    });

    fn(send, on).then((value) => end(null, value), (err) => end(err));
  });
}

// ---------- armazenamento do site (localStorage e IndexedDB) ----------
//
// Sites com Firebase (ex.: ElevenLabs) guardam a sessão no IndexedDB, não em cookies.
// Para ler (no navegador) e gravar (na conta do Multiverse) sem rodar o código do site,
// a página do endereço do site é trocada por uma página vazia na hora do pedido
// (Fetch.fulfillRequest): a origem é a do site, o conteúdo é nosso, nada vai à rede.

const BLANK_PAGE = Buffer.from('<!doctype html><meta charset="utf-8"><title>Multiverse</title>').toString('base64');
const STORAGE_MAX = 20 * 1024 * 1024; // acima disso, o armazenamento não é copiado

// Roda dentro da página vazia, no navegador: devolve o armazenamento em JSON.
const EXPORT_STORAGE = `(async () => {
  const p = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const out = { localStorage: {}, indexedDB: [] };
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); out.localStorage[k] = localStorage.getItem(k); }
  const dbs = indexedDB.databases ? await indexedDB.databases() : [];
  for (const { name } of dbs) {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open(name);
      r.onupgradeneeded = () => r.transaction.abort(); // não existia: nada a ler
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }).catch(() => null);
    if (!db) continue;
    const stores = [];
    for (const sn of db.objectStoreNames) {
      const st = db.transaction(sn, 'readonly').objectStore(sn);
      const [keys, values] = await Promise.all([p(st.getAllKeys()), p(st.getAll())]);
      const indexes = [...st.indexNames].map((n) => { const ix = st.index(n); return { name: n, keyPath: ix.keyPath, unique: ix.unique, multiEntry: ix.multiEntry }; });
      stores.push({ name: sn, keyPath: st.keyPath, autoIncrement: st.autoIncrement, indexes, keys, values });
    }
    out.indexedDB.push({ name, version: db.version, stores });
    db.close();
  }
  return JSON.stringify(out);
})()`;

// Abre a origem do site numa página vazia do navegador sem janela e devolve { sid, targetId }.
async function openBlankOrigin(send, on, origin) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: sid } = await send('Target.attachToTarget', { targetId, flatten: true });
  on(({ method, params, sessionId }) => {
    if (method !== 'Fetch.requestPaused' || sessionId !== sid) return;
    send('Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      body: BLANK_PAGE,
    }, sid).catch(() => {});
  });
  await send('Network.enable', {}, sid);
  await send('Network.setBypassServiceWorker', { bypass: true }, sid);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sid);
  await send('Page.navigate', { url: `${origin}/` }, sid);
  for (let i = 0; i < 50; i++) {
    const { result } = await send('Runtime.evaluate', { expression: 'location.origin + "|" + document.readyState', returnByValue: true }, sid);
    if (result?.value === `${origin}|complete`) return { sid, targetId };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`a página vazia de ${origin} não abriu`);
}

// Lê (e, sem keep, apaga do perfil) o localStorage e o IndexedDB da origem do site.
async function takeSiteStorage(send, on, origin, { keep = false, log = () => {} } = {}) {
  let data = null;
  try {
    const { sid, targetId } = await openBlankOrigin(send, on, origin);
    const { result, exceptionDetails } = await send('Runtime.evaluate',
      { expression: EXPORT_STORAGE, awaitPromise: true, returnByValue: true }, sid);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    const json = result?.value ?? '';
    if (json.length > STORAGE_MAX) log(`armazenamento de ${origin} grande demais (${json.length} bytes): não copiado`);
    else data = JSON.parse(json);
    if (!keep) {
      // Apaga do perfil, de dentro da própria página (o Storage.clearDataForOrigin do
      // protocolo dá "Internal error" no modo sem janela).
      const cleared = await send('Runtime.evaluate', { expression: CLEAR_STORAGE, awaitPromise: true, returnByValue: true }, sid);
      if (cleared.exceptionDetails) log(`armazenamento de ${origin} não apagado do perfil: ${cleared.exceptionDetails.text}`);
    }
    await send('Target.closeTarget', { targetId }).catch(() => {});
  } catch (err) {
    log(`armazenamento de ${origin} não lido: ${err.message}`);
  }
  return data;
}

const CLEAR_STORAGE = `(async () => {
  localStorage.clear();
  const dbs = indexedDB.databases ? await indexedDB.databases() : [];
  await Promise.all(dbs.map(({ name }) => new Promise((res) => {
    const r = indexedDB.deleteDatabase(name);
    r.onsuccess = r.onerror = res;
    setTimeout(res, 3000);
  })));
  return dbs.length;
})()`;

// Resumo para o registro: "3 chaves de localStorage, firebaseLocalStorageDb (1 registro)".
function describeStorage(data) {
  if (!data) return 'nada';
  const ls = Object.keys(data.localStorage ?? {}).length;
  const dbs = (data.indexedDB ?? []).map((d) =>
    `${d.name} (${d.stores.reduce((n, s) => n + s.values.length, 0)} registro(s))`);
  return [`${ls} chave(s) de localStorage`, ...dbs].join(', ');
}

async function takeSiteCookies(send, domain, { keep = false } = {}) {
  const { cookies } = await send('Storage.getCookies');
  const mine = cookies.filter((c) => belongsTo(c.domain, domain));
  if (!keep && mine.length) {
    // Apagar = regravar já vencido.
    await send('Storage.setCookies', {
      cookies: mine.map((c) => ({ name: c.name, value: '', domain: c.domain, path: c.path, secure: c.secure, expires: 1 })),
    });
  }
  return mine;
}

// No macOS o navegador continua rodando depois que a última janela fecha. Sem canal de
// depuração ligado (veja o topo), o sinal de "todas as abas fechadas" vem dos processos:
// cada aba (página) é um filho "--type=renderer". Depois de ter havido algum, nenhum por
// 2 verificações seguidas (~3 s) = janela fechada. Devolve a função que para a vigia.
function watchAllWindowsClosed(proc, log, onClosed, intervalMs = 1500) {
  let seen = false;
  let emptyChecks = 0;
  let last = -1;
  let stopped = false;
  const check = () => {
    if (stopped || proc.exitCode !== null) return;
    const ps = spawn('ps', ['-axo', 'ppid=,command='], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    ps.stdout.on('data', (c) => { out += c; });
    ps.once('error', () => {});
    ps.once('close', () => {
      if (stopped) return;
      const renderers = out.split('\n').filter((l) => {
        const m = l.trim().match(/^(\d+)\s+(.*)$/);
        return m && Number(m[1]) === proc.pid && m[2].includes('--type=renderer');
      }).length;
      if (renderers !== last) {
        log(`abas do navegador: ${renderers} processo(s) de página`);
        last = renderers;
      }
      if (renderers > 0) {
        seen = true;
        emptyChecks = 0;
      } else if (seen && ++emptyChecks >= 2) {
        stopped = true;
        clearInterval(timer);
        onClosed();
      }
    });
  };
  const timer = setInterval(check, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

let current = null; // login em andamento: { cancel }

function cancelBrowserLogin() {
  current?.cancel();
}

/**
 * Abre `startUrl` (a página de login do site) numa janela comum do navegador real e
 * espera o usuário fechá-la. Resolve com:
 *   { cookies, storage, origin }  cookies do site (formato do protocolo do Chrome) e o
 *                        localStorage/IndexedDB da origem (null se não deu para ler)
 *   { cancelled: true }  outro login começou, ou o app está fechando
 *   { timeout: true }    passou do tempo
 *   { error }            sem navegador ('no-browser') ou falha
 */
// keepSite (EXPERIMENTO, serviços do próprio Google como o Firebase): o site é o Google, e
// os cookies dele são o login do Google do perfil. Copia sem apagar, para o perfil
// continuar logado no Google (é dele que o "Entrar com Google" dos outros sites depende).
async function siteLoginInBrowser({ startUrl, profileDir, timeoutMs = 15 * 60_000, log = () => {}, onClosed = () => {}, keepSite = false }) {
  const exe = findBrowser();
  if (!exe) return { error: 'no-browser' };
  if (current) await current.cancel();
  const domain = siteDomain(new URL(startUrl).hostname);
  const origin = new URL(startUrl).origin;

  if (keepSite) {
    log(`serviço do Google (${domain}): o perfil não é limpo e fica logado`);
  } else {
    try {
      // Começa sem sessão do site no perfil (cada conta do Multiverse é uma pessoa diferente).
      const old = await withHeadlessBrowser(exe, profileDir, async (send, on) => {
        const cookies = await takeSiteCookies(send, domain);
        const storage = await takeSiteStorage(send, on, origin, { log });
        return { cookies, storage };
      });
      log(`perfil limpo (${old.cookies.length} cookies do site apagados; armazenamento: ${describeStorage(old.storage)})`);
    } catch (err) {
      return { error: `não foi possível preparar o navegador: ${err.message}` };
    }
  }

  // A janela de verdade: nenhum canal ligado.
  markCleanExit(profileDir);
  log('janela do navegador aberta');
  const outcome = await new Promise((resolve) => {
    const proc = spawn(exe, [...COMMON_FLAGS(profileDir), '--new-window', startUrl], { stdio: 'ignore' });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (current?.proc === proc) current = null;
      resolve(value);
    };
    const stop = () => new Promise((r) => {
      if (proc.exitCode !== null) return r();
      proc.once('exit', r);
      proc.kill();
    });
    const unwatch = process.platform === 'darwin'
      ? watchAllWindowsClosed(proc, log, () => {
        // No Mac, fechar a última janela não encerra o navegador: encerra aqui (SIGTERM é
        // fechamento normal, que grava os cookies) e segue como se ele tivesse saído.
        log('nenhuma aba aberta: encerrando o navegador');
        proc.kill('SIGTERM');
      })
      : () => {};
    current = { proc, cancel: async () => { unwatch(); finish({ cancelled: true }); await stop(); } };
    const timer = setTimeout(async () => { unwatch(); finish({ timeout: true }); await stop(); }, timeoutMs);
    proc.once('error', (err) => { unwatch(); finish({ error: err.message }); });
    proc.once('exit', () => { unwatch(); finish({ closed: true }); });
  });
  if (!outcome.closed) return outcome;
  log('janela do navegador fechada');
  onClosed();

  try {
    const { cookies, storage } = await withHeadlessBrowser(exe, profileDir, async (send, on) => {
      const cookies = await takeSiteCookies(send, domain, { keep: keepSite });
      const storage = await takeSiteStorage(send, on, origin, { log, keep: keepSite });
      return { cookies, storage };
    });
    log(`janela fechada: ${cookies.length} cookies do site; armazenamento de ${origin}: ${describeStorage(storage)}`);
    return { cookies, storage, origin };
  } catch (err) {
    return { error: `não foi possível ler a sessão: ${err.message}` };
  }
}

module.exports = { siteLoginInBrowser, cancelBrowserLogin, findBrowser, describeStorage, BLANK_PAGE };
