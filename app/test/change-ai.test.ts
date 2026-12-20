// Changing an agent's AI (SPEC §16.29): the identity and what it holds stay; the connection gets a new
// token, and the old type's ways in are closed (Claude's entry, ChatGPT's sign-ins, the runner).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Catalog } from '../src/core/catalog.ts';
import { Services } from '../src/app/services.ts';
import { createHandlers } from '../src/app/handlers.ts';

function setup() {
  const catalog = new Catalog({ fetchImpl: (async () => new Response(JSON.stringify({ services: [] }))) as unknown as typeof fetch });
  const s = new Services({ dbPath: ':memory:', masterKey: randomBytes(32), version: 'test', changed: () => {}, catalog });
  const config = join(mkdtempSync(join(tmpdir(), 'meadow-change-ai-')), 'claude_desktop_config.json');
  let running: boolean | null = false;
  const handle = createHandlers(s, {
    execPath: 'C:/Apps/Meadow/Meadow.exe', bridgeScript: 'C:/Data/Meadow/bridge/meadow-bridge.js', claudeConfigPath: config,
    claudeRunning: async () => running, copy: () => {}, openExternal: () => {}, saveFile: async () => null, openFile: async () => null, confirmMove: async () => false,
  });
  const agent = (display: string, type: 'claude' | 'chatgpt' | 'other') => {
    const id = s.core.createAgent(display).id;
    s.connections.set(id, type, display);
    return id;
  };
  const servers = () => Object.keys(JSON.parse(readFileSync(config, 'utf8')).mcpServers ?? {});
  return { s, handle, agent, servers, setRunning: (r: boolean | null) => { running = r; } };
}

const conn = (s: Services, a: string) => ({ ...s.connections.get(a) });

function oauthRows(s: Services, agent: string) {
  return ['oauth_tokens', 'oauth_codes', 'oauth_requests'].map((t) => (s.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE agent = ?`).get(agent) as any).n);
}

function signIn(s: Services, agent: string) {
  const now = Date.now();
  s.db.prepare("INSERT OR IGNORE INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES ('c1', 'ChatGPT', '[]', ?)").run(now);
  s.db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, agent, resource, expires_at, created_at) VALUES (?, 'access', 'c1', ?, 'r', ?, ?)").run(`t-${agent}`, agent, now + 3_600_000, now);
  s.db.prepare("INSERT INTO oauth_codes (code_hash, client_id, agent, redirect_uri, challenge, resource, expires_at) VALUES (?, 'c1', ?, 'u', 'x', 'r', ?)").run(`c-${agent}`, agent, now + 600_000);
  s.db.prepare("INSERT INTO oauth_requests (id, client_id, agent, redirect_uri, challenge, resource, match, created_at) VALUES (?, 'c1', ?, 'u', 'x', 'r', 'K7QM3XPD', ?)").run(`q-${agent}`, agent, now);
}

test('Claude to ChatGPT: a new token, Claude’s entry goes, and everything the agent holds stays', async () => {
  const { s, handle, agent, servers } = setup();
  const w = s.wallets.create('Everyday', '1.00');
  const a = agent('Chappy', 'claude');
  const b = agent('Juniper', 'claude');
  s.wallets.assign(a, w.id);
  s.notes.set(a, 'agent', '', 'Remember the meadow.', 'you');
  assert.equal(((await handle('connectClaude', { agent: a })) as any).ok, true);
  assert.equal(((await handle('connectClaude', { agent: b })) as any).ok, true);
  const token = s.connections.token(a);

  assert.deepEqual(await handle('changeAi', { agent: a, type: 'chatgpt' }), { ok: true });
  assert.deepEqual(conn(s, a), { type: 'chatgpt', name: 'Chappy' });
  assert.notEqual(s.connections.token(a), token, 'whatever held the old token stops working');
  assert.equal(s.connections.resolve(token!), null);
  assert.deepEqual(servers(), ['meadow-juniper'], 'only this agent’s entry goes');
  assert.equal((s.db.prepare('SELECT wallet FROM agents WHERE id = ?').get(a) as any).wallet, w.id, 'the wallet stays');
  assert.equal(s.notes.list(a).length, 1, 'notes stay');
  assert.equal(s.activity.list(a)[0].text, 'Changed the AI from Claude to ChatGPT.');
  assert.equal(s.activity.list(a)[0].who, 'you');
  s.stop();
});

test('leaving Claude waits for Claude Desktop to close, but only when its entry is there', async () => {
  const { s, handle, agent, servers, setRunning } = setup();
  const a = agent('Chappy', 'claude');
  await handle('connectClaude', { agent: a });
  setRunning(true);
  const r: any = await handle('changeAi', { agent: a, type: 'other' });
  assert.equal(r.ok, false);
  assert.match(r.error, /Claude is still open/);
  assert.deepEqual(conn(s, a), { type: 'claude', name: 'Chappy' }, 'nothing changed');
  assert.deepEqual(servers(), ['meadow-chappy']);

  const c = agent('Juniper', 'claude'); // never connected: nothing in Claude's file to protect
  assert.deepEqual(await handle('changeAi', { agent: c, type: 'other' }), { ok: true });
  setRunning(false);
  assert.deepEqual(await handle('changeAi', { agent: a, type: 'other' }), { ok: true });
  assert.deepEqual(servers(), []);
  s.stop();
});

test('leaving ChatGPT revokes every sign-in for the agent, and no other agent’s', async () => {
  const { s, handle, agent } = setup();
  const a = agent('Chappy', 'chatgpt');
  const b = agent('Juniper', 'chatgpt');
  signIn(s, a);
  signIn(s, b);
  assert.deepEqual(await handle('changeAi', { agent: a, type: 'claude' }), { ok: true });
  assert.deepEqual(oauthRows(s, a), [0, 0, 0]);
  assert.deepEqual(oauthRows(s, b), [1, 1, 1]);
  assert.deepEqual(s.oauth.authorized().map((x) => x.agent), [b]);
  assert.equal(s.activity.list(a)[0].text, 'Changed the AI from ChatGPT to Claude.');
  s.stop();
});

test('leaving Other turns the runner off and keeps its settings and key', async () => {
  const { s, handle, agent } = setup();
  const a = agent('Chappy', 'other');
  s.runner.configure(a, { enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5', rooms: ['r1'], apiKey: 'sk-test' });
  assert.deepEqual(await handle('changeAi', { agent: a, type: 'chatgpt' }), { ok: true });
  const c = s.runner.config(a)!;
  assert.equal(c.enabled, false);
  assert.deepEqual([c.model, c.rooms, c.hasKey], ['claude-sonnet-5-5', ['r1'], true]);
  assert.deepEqual(await handle('changeAi', { agent: a, type: 'other' }), { ok: true });
  assert.equal(s.runner.config(a)!.enabled, false, 'changing back offers the settings, still off');
  s.stop();
});

test('the same type changes nothing; an unknown type or agent is refused', async () => {
  const { s, handle, agent } = setup();
  const a = agent('Chappy', 'chatgpt');
  const token = s.connections.token(a);
  assert.deepEqual(await handle('changeAi', { agent: a, type: 'chatgpt' }), { ok: true });
  assert.equal(s.connections.token(a), token);
  assert.equal(s.activity.list(a).length, 0);
  for (const type of ['runner', 'toString', '', 42]) {
    assert.match(((await handle('changeAi', { agent: a, type })) as any).error, /Choose Claude, ChatGPT, or Other/);
  }
  assert.match(((await handle('changeAi', { agent: 'a_nobody', type: 'claude' })) as any).error, /no such agent/);
  assert.deepEqual(conn(s, a), { type: 'chatgpt', name: 'Chappy' });
  s.stop();
});
