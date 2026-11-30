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

// Abre o perfil sem janela, com o canal ligado, roda fn(send) e fecha.
function withHeadlessBrowser(exe, profileDir, fn, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(exe, [...COMMON_FLAGS(profileDir), '--headless=new', '--remote-debugging-pipe', 'about:blank'],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const toBrowser = proc.stdio[3];
    const fromBrowser = proc.stdio[4];
    const waiting = new Map();
    let nextId = 1;
    let buffer = Buffer.alloc(0);
    let settled = false;

    const send = (method, params = {}) => new Promise((res, rej) => {
      const id = nextId++;
      waiting.set(id, { res, rej });
      toBrowser.write(JSON.stringify({ id, method, params }) + '\0');
    });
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
        const w = msg && waiting.get(msg.id);
        if (!w) continue;
        waiting.delete(msg.id);
        msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result);
      }
    });

    fn(send).then((value) => end(null, value), (err) => end(err));
  });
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

let current = null; // login em andamento: { cancel }

function cancelBrowserLogin() {
  current?.cancel();
}

/**
 * Abre `startUrl` (a página de login do site) numa janela comum do navegador real e
 * espera o usuário fechá-la. Resolve com:
 *   { cookies }          cookies do site lidos do perfil (formato do protocolo do Chrome)
 *   { cancelled: true }  outro login começou, ou o app está fechando
 *   { timeout: true }    passou do tempo
 *   { error }            sem navegador ('no-browser') ou falha
 */
async function siteLoginInBrowser({ startUrl, profileDir, timeoutMs = 15 * 60_000, log = () => {}, onClosed = () => {} }) {
  const exe = findBrowser();
  if (!exe) return { error: 'no-browser' };
  if (current) await current.cancel();
  const domain = siteDomain(new URL(startUrl).hostname);

  try {
    // Começa sem sessão do site no perfil (cada conta do Multiverse é uma pessoa diferente).
    const old = await withHeadlessBrowser(exe, profileDir, (send) => takeSiteCookies(send, domain));
    log(`perfil limpo (${old.length} cookies do site apagados)`);
  } catch (err) {
    return { error: `não foi possível preparar o navegador: ${err.message}` };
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
    current = { proc, cancel: async () => { finish({ cancelled: true }); await stop(); } };
    const timer = setTimeout(async () => { finish({ timeout: true }); await stop(); }, timeoutMs);
    proc.once('error', (err) => finish({ error: err.message }));
    proc.once('exit', () => finish({ closed: true }));
  });
  if (!outcome.closed) return outcome;
  log('janela do navegador fechada');
  onClosed();

  try {
    const cookies = await withHeadlessBrowser(exe, profileDir, (send) => takeSiteCookies(send, domain));
    log(`janela fechada: ${cookies.length} cookies do site`);
    return { cookies };
  } catch (err) {
    return { error: `não foi possível ler a sessão: ${err.message}` };
  }
}

module.exports = { siteLoginInBrowser, cancelBrowserLogin, findBrowser };
