// Starts Firefox and drives it over WebDriver BiDi, with no dependencies (Node's WebSocket).
//
// launchFirefox() starts the browser with a fresh profile and returns a session with:
// - send(method, params): one BiDi command, resolving with its result;
// - on(event, handler): subscribe to BiDi events (after session.subscribe);
// - close(): end the session, stop the browser and delete the profile.
import {spawn} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import {join} from 'node:path';

const LISTENING = /WebDriver BiDi listening on (ws:\/\/\S+)/;

/** user.js lines for `prefs` (values are written as JSON, which matches the pref syntax). */
export function userJs(prefs) {
  return Object.entries(prefs).map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`).join('\n') + '\n';
}

/**
 * `profile` reuses a profile directory (a browser restart); without it a fresh one is created.
 * close({keepProfile: true}) leaves the profile for the next launch.
 */
export async function launchFirefox({binary, prefs = {}, headless = true, timeoutMs = 30000, profile: existing}) {
  const profile = existing ?? await mkdtemp(join(os.tmpdir(), 'quietpage-firefox-'));
  await writeFile(join(profile, 'user.js'), userJs({
    'browser.shell.checkDefaultBrowser': false,
    'browser.startup.homepage_override.mstone': 'ignore',
    'datareporting.policy.dataSubmissionEnabled': false,
    'toolkit.telemetry.reportingpolicy.firstRun': false,
    'app.update.disabledForTesting': true,
    ...prefs,
  }));
  const args = ['--remote-debugging-port=0', '--profile', profile, '--no-remote', ...(headless ? ['--headless'] : []), 'about:blank'];
  // System access lets the tests open extension pages from the browser window (see openTab).
  const child = spawn(binary, args, {stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1'}});
  let log = '';
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Firefox did not start BiDi:\n' + log)), timeoutMs);
    const onData = chunk => {
      log += chunk;
      const match = LISTENING.exec(log);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`Firefox exited (${code}):\n` + log)); });
  });
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });

  const socket = new WebSocket(url + '/session');
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('BiDi connection failed')); });
  let nextId = 1;
  const pending = new Map();
  const handlers = new Map();
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id !== undefined && pending.has(message.id)) {
      const {resolve, reject, method} = pending.get(message.id);
      pending.delete(message.id);
      if (message.type === 'error') reject(new Error(`${method}: ${message.error}: ${message.message}`));
      else resolve(message.result);
    } else if (message.type === 'event') {
      for (const handler of handlers.get(message.method) ?? []) handler(message.params);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, {resolve, reject, method});
    socket.send(JSON.stringify({id, method, params}));
  });
  await send('session.new', {capabilities: {}});
  return {
    send,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    log: () => log,
    profile,
    async close({keepProfile = false} = {}) {
      try { await send('browser.close'); } catch {}
      socket.close();
      await new Promise(resolve => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 10000);
        child.on('exit', () => { clearTimeout(timer); resolve(); });
      });
      if (!keepProfile) await rm(profile, {recursive: true, force: true});
    },
  };
}
