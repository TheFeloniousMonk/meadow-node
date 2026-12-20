// The setup travels with the agent (SPEC §16.12.1): a backup holds Claude's entry, the ChatGPT tunnel
// with its ngrok token, and the runner with its key; a restore puts them back without overriding
// this computer's own tunnel, without writing Claude's file, and with the runner off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Catalog } from '../src/core/catalog.ts';
import { Services } from '../src/app/services.ts';
import { createHandlers } from '../src/app/handlers.ts';
import { makeBackup, readBackup } from '../src/core/backup.ts';

const PW = 'long enough';

function computer() {
  const catalog = new Catalog({ fetchImpl: (async () => new Response(JSON.stringify({ services: [] }))) as unknown as typeof fetch });
  const s = new Services({ dbPath: ':memory:', masterKey: randomBytes(32), version: 'test', changed: () => {}, catalog });
  // The tunnel's settings are saved as in the app; nothing listens or reaches ngrok in a test.
  s.listenPublic = async () => {};
  const config = join(mkdtempSync(join(tmpdir(), 'meadow-setup-')), 'claude_desktop_config.json');
  let file: Buffer | null = null;
  let saved: Buffer | null = null;
  const handle = createHandlers(s, {
    execPath: 'C:/Apps/Meadow/Meadow.exe', bridgeScript: 'C:/Data/Meadow/bridge/meadow-bridge.js', claudeConfigPath: config,
    claudeRunning: async () => false, copy: () => {}, openExternal: () => {}, confirmMove: async () => false,
    saveFile: async (_name: string, data: Buffer) => ((saved = data), 'C:/x/agent.meadow-backup'),
    openFile: async () => (file ? { name: 'agent.meadow-backup', data: file } : null),
  } as any);
  const agent = (display: string, type: 'claude' | 'chatgpt' | 'other') => {
    const id = s.core.createAgent(display).id;
    s.connections.set(id, type, display);
    return id;
  };
  const backup = async (a: string) => {
    await handle('backup', { agent: a, password: PW });
    return saved!;
  };
  const restore = async (b: Buffer, replace = false) => {
    file = b;
    await handle('restoreOpen', {});
    const preview: any = await handle('restorePreview', { password: PW });
    const result: any = await handle('restoreApply', { password: PW, replace });
    return { preview, result };
  };
  return { s, handle, agent, backup, restore, config };
}

test('ChatGPT behind ngrok comes back behind the same ngrok tunnel on a computer with none, and pairs again', async () => {
  const A = computer();
  const a = A.agent('Chappy', 'chatgpt');
  await A.s.setTunnel({ provider: 'ngrok', ngrokToken: 'tok-ngrok-1' });
  const file = await A.backup(a);
  assert.equal(file.includes('tok-ngrok-1'), false, 'the token is inside the encryption');
  assert.deepEqual(readBackup(file, PW).setup, { chatgpt: { provider: 'ngrok', url: null, ngrokToken: 'tok-ngrok-1' } });

  const B = computer();
  const { preview, result } = await B.restore(file);
  assert.equal(preview.setup, 'ChatGPT, through an ngrok tunnel.');
  assert.deepEqual({ ...B.s.connections.get(a) }, { type: 'chatgpt', name: 'Chappy' });
  assert.equal(B.s.settings().tunnelProvider, 'ngrok');
  assert.equal(B.s.ngrokToken(), 'tok-ngrok-1');
  assert.equal(result.next, 'chatgptCode');
  assert.match(result.notes.join(' '), /same address as before/);
  assert.match(result.notes.join(' '), /signs in again once/);
  assert.equal(B.s.oauth.authorized().length, 0, 'no ChatGPT sign-in is carried');
  A.s.stop();
  B.s.stop();
});

test('a tunnel already on this computer is kept: a different one says where to point ChatGPT, the same one needs nothing', async () => {
  const A = computer();
  const a = A.agent('Chappy', 'chatgpt');
  await A.s.setTunnel({ provider: 'ngrok', ngrokToken: 'tok-ngrok-1' });
  const file = await A.backup(a);

  const B = computer();
  await B.s.setTunnel({ provider: 'custom', url: 'https://mine.example' });
  const { result } = await B.restore(file);
  assert.equal(B.s.settings().tunnelProvider, 'custom');
  assert.equal(B.s.settings().tunnelUrl, 'https://mine.example');
  assert.equal(B.s.ngrokToken(), null, 'the backup’s token is not set here');
  assert.equal(result.next, 'chatgptSetup');
  assert.match(result.notes.join(' '), /https:\/\/mine\.example\/chappy\/mcp/);

  const C = computer();
  await C.s.setTunnel({ provider: 'ngrok', ngrokToken: 'tok-ngrok-1' });
  const same = (await C.restore(file)).result;
  assert.equal(same.next, 'chatgptCode');
  assert.match(same.notes.join(' '), /already has the same tunnel/);
  for (const x of [A, B, C]) x.s.stop();
});

test('a custom tunnel comes back with its address; a file without the ngrok token, or without a setup, asks for it', async () => {
  const A = computer();
  const a = A.agent('Chappy', 'chatgpt');
  await A.s.setTunnel({ provider: 'custom', url: 'https://chappy.example.org' });
  const file = await A.backup(a);
  const B = computer();
  const { preview, result } = await B.restore(file);
  assert.equal(preview.setup, 'ChatGPT, through your own tunnel at chappy.example.org.');
  assert.equal(B.s.settings().tunnelUrl, 'https://chappy.example.org');
  assert.equal(result.next, 'chatgptCode');

  const noToken = makeBackup(A.s.db, A.s.vault, a, PW, Date.now(), { chatgpt: { provider: 'ngrok', url: null, ngrokToken: null } });
  const C = computer();
  const r1 = (await C.restore(noToken)).result;
  assert.equal(C.s.settings().tunnelProvider, 'none');
  assert.equal(r1.next, 'chatgptSetup');
  assert.match(r1.notes.join(' '), /ngrok token was not in the backup/);

  const old = makeBackup(A.s.db, A.s.vault, a, PW); // as made before §16.12.1
  const D = computer();
  const r2 = await D.restore(old);
  assert.equal(r2.preview.setup, 'ChatGPT (this backup is older and does not hold its setup).');
  assert.deepEqual(r2.result, { agent: a, next: 'chatgptSetup', notes: [] });
  assert.equal(D.s.settings().tunnelProvider, 'none');
  for (const x of [A, B, C, D]) x.s.stop();
});

test('the runner comes back with its settings and key, off; a runner already here is kept', async () => {
  const A = computer();
  const a = A.agent('Chappy', 'other');
  A.s.runner.configure(a, { enabled: true, provider: 'openai', endpoint: 'https://api.example.com/v1', model: 'kimi-k2', rooms: ['r1', 'r2'], apiKey: 'sk-runner-1' });
  const file = await A.backup(a);
  assert.equal(file.includes('sk-runner-1'), false, 'the key is inside the encryption');

  const B = computer();
  const { preview, result } = await B.restore(file);
  assert.equal(preview.setup, 'Other, with the built-in runner on kimi-k2, in 2 rooms.');
  assert.deepEqual(B.s.runner.exportConfig(a), { enabled: false, provider: 'openai', endpoint: 'https://api.example.com/v1', model: 'kimi-k2', rooms: ['r1', 'r2'], apiKey: 'sk-runner-1' });
  assert.equal(result.next, 'runner');
  assert.match(result.notes.join(' '), /set up as before, and off/);

  // Replacing the agent on the first computer keeps the runner it has now.
  A.s.runner.configure(a, { enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5', rooms: ['r3'] });
  const again = await A.restore(file, true);
  assert.equal(A.s.runner.config(a)!.model, 'claude-sonnet-5-5');
  assert.equal(A.s.runner.config(a)!.enabled, true);
  assert.equal(again.result.next, null);
  A.s.stop();
  B.s.stop();
});

test('a connected Claude comes back with Connect Claude next; the restore never writes Claude’s file', async () => {
  const A = computer();
  const a = A.agent('Chappy', 'claude');
  assert.equal(((await A.handle('connectClaude', { agent: a })) as any).ok, true);
  const file = await A.backup(a);
  const B = computer();
  const { preview, result } = await B.restore(file);
  assert.equal(preview.setup, 'Claude, connected.');
  assert.equal(result.next, 'claude');
  assert.equal(existsSync(B.config), false);

  const c = A.agent('Juniper', 'claude'); // never connected
  const D = computer();
  const r = await D.restore(await A.backup(c));
  assert.equal(r.preview.setup, 'Claude, not connected.');
  assert.equal(r.result.next, null);
  A.s.stop();
  B.s.stop();
  D.s.stop();
});
