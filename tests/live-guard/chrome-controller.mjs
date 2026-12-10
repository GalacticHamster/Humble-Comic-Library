// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Local command mailbox for a dedicated Chrome validation browser. Cases are registered in
// the launch script. Mailbox commands cannot supply executable code or change case limits.
import {createHash} from 'node:crypto';
import {access, mkdir, readdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {LIST} from './session.mjs';

export async function packageTreeDigest(root) {
  const entries = await readdir(root, {recursive: true, withFileTypes: true});
  if (entries.some(entry => !entry.isFile() && !entry.isDirectory())) throw Error('Expected a tree of regular files and directories.');
  const files = entries
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath ?? entry.path, entry.name)).sort();
  const hash = createHash('sha256');
  for (const file of files) { hash.update(file.slice(root.length + 1)); hash.update(await readFile(file)); }
  return hash.digest('hex');
}

export async function serveChrome({session, directory, extension, cases, signal, log = () => {}}) {
  await mkdir(directory, {recursive: true});
  let armed = null, running = null;
  const dispatchMessage = async (op, args = {}) => {
    const result = await session.observerEval('chrome.runtime.sendMessage(' + JSON.stringify({type: 'HCL_DL', op, ...args}) + ')');
    if (!result?.ok) throw Error('Could not read the validation extension state.');
    return result.result;
  };
  const native = () => session.observerEval(LIST);
  const readState = () => dispatchMessage('state', {summaryOnly: true});
  const disarm = () => session.observerEval('chrome.storage.local.set({hclSmokePermit:null,hclSmokeNetwork:null,hclDownloadsExperimental:false}).then(()=>true)');
  const idle = async () => {
    if (running || armed) throw Error('Disarm the current case first.');
    const [active, state] = await Promise.all([native(), readState()]);
    if (active.some(item => item.state === 'in_progress') || state.syncBusy || state.discovery?.running ||
        Object.entries(state.counts).some(([key, count]) => count && !['completed', 'cancelled', 'failed', 'unresolved'].includes(key))) {
      throw Error('The validation browser still has work in progress.');
    }
    // A disarmed case retains its terminal and held history in the extension.
    await disarm();
  };
  const stateView = async () => {
    const [data, items, controls] = await Promise.all([readState(), native(), session.observerEval(
      'chrome.storage.local.get(["hclSmokePermit","hclSmokeNetwork","hclDownloadsExperimental"])')]);
    return {chromePid: session.child.pid, extensionId: session.extensionId, running: running?.name ?? null,
      armed: armed?.name ?? null, disarmed: !controls.hclSmokePermit && !controls.hclSmokeNetwork && !controls.hclDownloadsExperimental,
      nativeCount: items.length, activeTransfers: items.filter(item => item.state === 'in_progress').length,
      queue: data.counts, paused: data.paused, busy: data.syncBusy || Boolean(data.discovery?.running), restarts: session.restarts};
  };
  const write = async (id, value) => {
    const temporary = join(directory, 'out-' + id + '.tmp');
    await writeFile(temporary, JSON.stringify(value, null, 2));
    await rename(temporary, join(directory, 'out-' + id + '.json'));
  };
  const stop = async () => {
    armed = null;
    if (running) {
      const active = running;
      active.abort.abort();
      await active.done;
    }
    await disarm();
  };
  await idle();
  log('Chrome validation controller ready. Browser is disarmed.');
  try {
    while (!signal?.aborted) {
      if (armed?.expires < Date.now()) armed = null;
      if (!running) {
        session.net.length = 0;
        session.requests.length = 0;
        session.events.length = 0;
      }
      const commands = (await readdir(directory)).filter(name => /^in-[a-z0-9-]{1,48}\.json$/u.test(name)).sort();
      for (const file of commands) {
        const id = file.slice(3, -5);
        const incoming = join(directory, file);
        const request = join(directory, 'seen-' + id + '.json');
        const consumed = await access(request).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
        if (consumed) {
          await rm(incoming);
          log('Ignored duplicate command ID ' + id);
          continue;
        }
        await rename(incoming, request);
        try {
          const command = JSON.parse(await readFile(request, 'utf8'));
          switch (command.op) {
            case 'status':
              await write(id, {ok: true, ...await stateView()});
              break;
            case 'arm':
              if (!Object.hasOwn(cases, command.case)) throw Error('Unknown validation case.');
              await idle();
              armed = {name: command.case, expires: Date.now() + 60_000};
              await write(id, {ok: true, armed: armed.name});
              break;
            case 'disarm':
              await stop();
              await write(id, {ok: true, ...await stateView()});
              break;
            case 'run': {
              if (!armed || armed.expires < Date.now() || armed.name !== command.case || running) throw Error('Arm this validation case first.');
              const name = armed.name;
              const active = {name, abort: new AbortController()};
              armed = null;
              running = active;
              await write(id, {ok: true, running: name});
              active.done = (async () => {
                let result;
                try { result = {ok: true, result: await cases[name]({session, signal: active.abort.signal, log})}; }
                catch (error) { result = {ok: false, error: String(error.message ?? error)}; }
                try { await disarm(); }
                catch { result = {ok: false, error: 'Could not disarm the validation extension.'}; }
                try { await write(id + '-result', result); }
                finally { running = null; }
              })().catch(error => log('Could not write the case result: ' + error.message));
              break;
            }
            case 'restart-worker':
              await idle();
              await session.stopBackground();
              await write(id, {ok: true, ...await stateView()});
              break;
            case 'reload-extension':
              await idle();
              if (!/^[0-9a-f]{64}$/u.test(command.digest) || await packageTreeDigest(extension) !== command.digest) {
                throw Error('The extension tree differs from the requested validation build.');
              }
              await session.reloadExtension();
              await idle();
              await write(id, {ok: true, ...await stateView()});
              break;
            default:
              throw Error('Unknown controller command.');
          }
        } catch (error) { await write(id, {ok: false, error: String(error.message ?? error)}); }
      }
      await pause(200);
    }
  } finally { await stop(); }
}
