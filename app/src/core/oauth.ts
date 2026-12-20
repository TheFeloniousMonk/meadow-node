// OAuth for the tunneled MCP interface (SPEC §16.7.2). The tunnel makes the
// interface reachable from the internet, and behind it is an agent whose
// wallet signs without asking, so it answers only clients the person approved
// in the app window. The app is both the authorization server and the
// resource server, as the MCP authorization spec and ChatGPT expect:
//
// - dynamic client registration (RFC 7591), redirects only to ChatGPT;
// - authorization code with PKCE S256 (RFC 7636), resource indicators (RFC 8707);
// - each authorization request waits for the person: the browser page shows
//   an 8-character code, and the person types it into the app. Nothing pops
//   up for an incoming request, so a stranger who knows the tunnel's address
//   cannot win a click; a request no one types the code for simply expires
//   (security review F3, 2026-09-29);
// - access tokens for one hour, refresh tokens for 30 days, rotated on use,
//   bound to one agent's resource; stored as hashes; revocable in Settings.

import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Db } from './db.ts';
import type { Diagnostics } from './diagnostics.ts';

export const OAUTH = {
  requestMs: 10 * 60_000, // an authorization request waits this long for the person
  codeMs: 5 * 60_000,
  accessMs: 3600_000,
  refreshMs: 30 * 24 * 3600_000,
  maxPending: 40, // open requests at once (one per client, so more than there can be clients); past it, the oldest goes
  // Registration is open to anyone who knows the tunnel's address, so it is bounded:
  maxUnusedClients: 20, // registered clients that hold no token; past it the oldest is forgotten, never a new one refused
  unusedClientMs: 24 * 3600_000, // an unused registration is forgotten after a day
  registerPerMinute: 10, // per source address
  maxRedirectLength: 512,
  scope: 'meadow',
};

/** Where an approved client may be sent back to: ChatGPT only. */
/** The code the person types: 8 characters, with no 0/O, 1/I/L, or U to misread. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
export const formatCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;
/** What the person typed, as a code: case, spaces, and dashes do not matter. */
export const normalizeCode = (typed: string) => typed.toUpperCase().replace(/[\s-]/g, '');

export const REDIRECTS = [/^https:\/\/chatgpt\.com\/[\w\-./]*$/, /^https:\/\/chat\.openai\.com\/[\w\-./]*$/];

const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const token = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`;
const s256 = (verifier: string) => createHash('sha256').update(verifier, 'ascii').digest('base64url');

export type OAuthError = { error: string; error_description: string };
const err = (error: string, error_description: string): OAuthError => ({ error, error_description });

export interface PendingRequest {
  id: string;
  client: string;
  agent: string;
  match: string;
  createdAt: number;
}

export class OAuth {
  #db: Db;
  #now: () => number;
  #registrations = new Map<string, number[]>();
  #diagnostics?: Diagnostics;

  constructor({ db, now = Date.now, diagnostics }: { db: Db; now?: () => number; diagnostics?: Diagnostics }) {
    this.#db = db;
    this.#now = now;
    this.#diagnostics = diagnostics;
  }

  /** Sign-in events for the connection check (§16.17.1): outcomes only, never a code or token. */
  #record(what: 'issued' | 'refreshed' | 'refused' | 'revoked', agent: string, detail = '') {
    this.#diagnostics?.event('oauth', what, detail, agent);
  }

  /** Dynamic client registration (RFC 7591), public clients only, redirecting to ChatGPT only. */
  register(body: any, source = ''): OAuthError | Record<string, unknown> {
    const uris = body?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every((u) => typeof u === 'string' && u.length <= OAUTH.maxRedirectLength && REDIRECTS.some((r) => r.test(u)))) {
      return err('invalid_redirect_uri', 'This app accepts only ChatGPT as a client.');
    }
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none') {
      return err('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method none) are supported.');
    }
    const now = this.#now();
    const recent = (this.#registrations.get(source) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= OAUTH.registerPerMinute) return err('temporarily_unavailable', 'Too many registrations. Try again in a minute.');
    this.#registrations.set(source, [...recent, now]);
    for (const [k, v] of this.#registrations) if (!v.some((t) => t > now - 60_000)) this.#registrations.delete(k);
    // Storage stays bounded without refusing anyone: unused registrations are forgotten after a day,
    // and past the cap the oldest unused one goes (with any request it has waiting).
    const unused = `client_id NOT IN (SELECT client_id FROM oauth_tokens)`;
    this.#db.prepare(`DELETE FROM oauth_clients WHERE created_at < ? AND ${unused}`).run(now - OAUTH.unusedClientMs);
    const extra = this.#db.prepare(`SELECT client_id FROM oauth_clients WHERE ${unused} ORDER BY created_at`).all() as any[];
    for (const c of extra.slice(0, Math.max(0, extra.length - OAUTH.maxUnusedClients + 1))) {
      this.#db.prepare("UPDATE oauth_requests SET decision = 'replaced' WHERE client_id = ? AND decision IS NULL").run(c.client_id);
      this.#db.prepare('DELETE FROM oauth_clients WHERE client_id = ?').run(c.client_id);
    }
    const clientId = token('client');
    const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : 'ChatGPT';
    this.#db.prepare('INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').run(clientId, name, JSON.stringify(uris), this.#now());
    return {
      client_id: clientId, client_name: name, redirect_uris: uris, client_id_issued_at: Math.floor(this.#now() / 1000),
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    };
  }

  #client(id: string): { name: string; redirect_uris: string[] } | null {
    const c: any = this.#db.prepare('SELECT name, redirect_uris FROM oauth_clients WHERE client_id = ?').get(id);
    return c ? { name: c.name, redirect_uris: JSON.parse(c.redirect_uris) } : null;
  }

  /**
   * Starts an authorization request. `agentOf(resource)` names the agent a
   * resource URL belongs to, or null. Errors before a valid redirect is known
   * are shown on the page, never redirected (RFC 6749 §4.1.2.1).
   */
  authorize(q: Record<string, string | undefined>, agentOf: (resource: string) => string | null, source = ''): OAuthError | { id: string; match: string } {
    const client = q.client_id ? this.#client(q.client_id) : null;
    if (!client) return err('invalid_client', 'This client is not registered with the app.');
    if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) return err('invalid_request', 'The redirect address is not one this client registered.');
    if (q.response_type !== 'code') return err('unsupported_response_type', 'Only the authorization code flow is supported.');
    if (q.code_challenge_method !== 'S256' || !q.code_challenge || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) return err('invalid_request', 'PKCE with S256 is required.');
    const agent = q.resource ? agentOf(q.resource) : null;
    if (!q.resource || !agent) return err('invalid_target', 'That address is not an agent on this app that ChatGPT may use.');
    this.#sweep();
    // One waiting request per client and per source: a new one replaces it. When the queue is
    // still full, the oldest goes, so a flood cannot keep the real ChatGPT out.
    this.#db.prepare("UPDATE oauth_requests SET decision = 'replaced' WHERE decision IS NULL AND (client_id = ? OR (source = ? AND source != ''))").run(q.client_id!, source);
    const open = this.#db.prepare('SELECT id FROM oauth_requests WHERE decision IS NULL ORDER BY created_at').all() as any[];
    for (const r of open.slice(0, Math.max(0, open.length - OAUTH.maxPending + 1))) this.#db.prepare("UPDATE oauth_requests SET decision = 'replaced' WHERE id = ?").run(r.id);
    const id = token('req');
    const match = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    this.#db.prepare(`INSERT INTO oauth_requests (id, client_id, agent, redirect_uri, state, challenge, resource, match, created_at, source)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, q.client_id!, agent, q.redirect_uri, q.state ?? null, q.code_challenge, q.resource, match, this.#now(), source);
    return { id, match };
  }

  #sweep() {
    const now = this.#now();
    this.#db.prepare("UPDATE oauth_requests SET decision = 'expired' WHERE decision IS NULL AND created_at < ?").run(now - OAUTH.requestMs);
    this.#db.prepare('DELETE FROM oauth_requests WHERE created_at < ?').run(now - 2 * OAUTH.requestMs);
    this.#db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(now);
    // Expired tokens stay a week, as hashes and refused, so the connection check can say a sign-in expired (§16.17.2).
    this.#db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(now - 7 * 24 * 3600 * 1000);
  }

  /** Requests waiting for the person, for the app window. */
  pending(): PendingRequest[] {
    this.#sweep();
    return (this.#db.prepare(`SELECT r.id, r.agent, r.match, r.created_at, c.name FROM oauth_requests r JOIN oauth_clients c ON c.client_id = r.client_id
                               WHERE r.decision IS NULL ORDER BY r.created_at`).all() as any[])
      .map((r) => ({ id: r.id, client: r.name, agent: r.agent, match: r.match, createdAt: r.created_at }));
  }

  /**
   * The person typed the code a browser page showed, on an agent's card
   * (§16.7.2): the one waiting request for that agent with that code is
   * approved. A code that matches two requests approves neither.
   */
  enterCode(agent: string, typed: string): { ok: true; client: string } | { ok: false; error: string } {
    this.#sweep();
    const code = normalizeCode(typed);
    if (!/^[2-9A-Z]{8}$/.test(code)) return { ok: false, error: 'The code has 8 letters and digits, like K7QM-3XPD.' };
    const rows = this.#db.prepare(`SELECT r.id, c.name FROM oauth_requests r JOIN oauth_clients c ON c.client_id = r.client_id
                                    WHERE r.decision IS NULL AND r.agent = ? AND r.match = ?`).all(agent, code) as any[];
    if (!rows.length) return { ok: false, error: 'No ChatGPT sign-in for this agent is waiting with that code. Check it, or start again from ChatGPT: a code lasts 10 minutes.' };
    if (rows.length > 1) {
      for (const r of rows) this.decide(r.id, false);
      return { ok: false, error: 'That code matched more than one request, so none was approved. Start again from ChatGPT.' };
    }
    this.decide(rows[0].id, true);
    return { ok: true, client: rows[0].name };
  }

  /** Approves or refuses one request. Approving issues a one-time code. */
  decide(id: string, approve: boolean) {
    const r: any = this.#db.prepare('SELECT * FROM oauth_requests WHERE id = ? AND decision IS NULL').get(id);
    if (!r) return;
    if (!approve) {
      this.#db.prepare("UPDATE oauth_requests SET decision = 'refused' WHERE id = ?").run(id);
      return;
    }
    const code = token('code');
    this.#db.prepare('INSERT INTO oauth_codes (code_hash, client_id, agent, redirect_uri, challenge, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(hash(code), r.client_id, r.agent, r.redirect_uri, r.challenge, r.resource, this.#now() + OAUTH.codeMs);
    this.#db.prepare("UPDATE oauth_requests SET decision = 'approved', code = ? WHERE id = ?").run(code, id);
  }

  /**
   * What the browser page waiting on a request does next: keep waiting, or go
   * back to the client with the code (once) or with access_denied.
   */
  status(id: string): { state: 'pending' | 'done' | 'expired'; redirect?: string } {
    this.#sweep();
    const r: any = this.#db.prepare('SELECT * FROM oauth_requests WHERE id = ?').get(id);
    if (!r || r.decision === 'expired' || r.decision === 'replaced') return { state: 'expired' };
    if (r.decision === null) return { state: 'pending' };
    const url = new URL(r.redirect_uri);
    if (r.decision === 'approved' && r.code) {
      url.searchParams.set('code', r.code);
      // The code is handed over once; the request no longer holds it.
      this.#db.prepare("UPDATE oauth_requests SET code = NULL, decision = 'delivered' WHERE id = ?").run(id);
    } else if (r.decision === 'delivered') {
      return { state: 'expired' };
    } else {
      url.searchParams.set('error', 'access_denied');
      url.searchParams.set('error_description', 'The person refused the connection in the Meadow app.');
    }
    if (r.state) url.searchParams.set('state', r.state);
    return { state: 'done', redirect: url.toString() };
  }

  /** The token endpoint: authorization_code with the PKCE verifier, or refresh_token (rotated). */
  token(form: Record<string, string | undefined>): OAuthError | Record<string, unknown> {
    const r = this.#token(form);
    if ('error' in r) this.#record('refused', (r as any).agent ?? '', `${r.error}: ${r.error_description}`);
    const { agent: _a, ...out } = r as any;
    return out;
  }

  #token(form: Record<string, string | undefined>): (OAuthError & { agent?: string }) | Record<string, unknown> {
    this.#sweep();
    if (form.grant_type === 'authorization_code') {
      const c: any = form.code ? this.#db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hash(form.code)) : null;
      if (!c) return err('invalid_grant', 'The code is unknown, used, or expired.');
      this.#db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(hash(form.code!));
      if (form.client_id !== c.client_id) return err('invalid_grant', 'The code was issued to another client.');
      if (form.redirect_uri !== undefined && form.redirect_uri !== c.redirect_uri) return err('invalid_grant', 'The redirect address does not match.');
      if (!form.code_verifier || s256(form.code_verifier) !== c.challenge) return err('invalid_grant', 'The PKCE verifier does not match.');
      if (form.resource !== undefined && form.resource !== c.resource) return err('invalid_target', 'The resource does not match the authorization.');
      this.#record('issued', c.agent);
      return this.#issue(c.client_id, c.agent, c.resource);
    }
    if (form.grant_type === 'refresh_token') {
      const t: any = form.refresh_token ? this.#db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(hash(form.refresh_token)) : null;
      if (!t) return err('invalid_grant', 'The refresh token is unknown, revoked, or expired.');
      if (t.expires_at < this.#now()) return { ...err('invalid_grant', 'The refresh token expired after 30 days unused.'), agent: t.agent };
      if (form.client_id !== undefined && form.client_id !== t.client_id) return { ...err('invalid_grant', 'The refresh token belongs to another client.'), agent: t.agent };
      this.#db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?').run(t.token_hash);
      this.#record('refreshed', t.agent);
      return this.#issue(t.client_id, t.agent, t.resource);
    }
    return err('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }

  #issue(client: string, agent: string, resource: string) {
    const access = token('mat');
    const refresh = token('mrt');
    const now = this.#now();
    const ins = this.#db.prepare('INSERT INTO oauth_tokens (token_hash, kind, client_id, agent, resource, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run(hash(access), 'access', client, agent, resource, now + OAUTH.accessMs, now);
    ins.run(hash(refresh), 'refresh', client, agent, resource, now + OAUTH.refreshMs, now);
    return { access_token: access, token_type: 'Bearer', expires_in: OAUTH.accessMs / 1000, refresh_token: refresh, scope: OAUTH.scope };
  }

  /** The agent a bearer token acts as, for this resource; null for anything else. */
  verify(bearer: string | undefined, resource: string): string | null {
    const r = this.check(bearer, resource);
    return 'agent' in r ? r.agent : null;
  }

  /** As verify, with why a token was refused, for the connection check (§16.17.1). */
  check(bearer: string | undefined, resource: string): { agent: string } | { why: 'none' | 'unknown or revoked' | 'expired' | 'for another agent' } {
    if (!bearer) return { why: 'none' };
    if (!/^mat_[A-Za-z0-9_-]{43}$/.test(bearer)) return { why: 'unknown or revoked' };
    const t: any = this.#db.prepare("SELECT agent, resource, expires_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'").get(hash(bearer));
    if (!t) return { why: 'unknown or revoked' };
    if (t.expires_at <= this.#now()) return { why: 'expired' };
    if (t.resource !== resource) return { why: 'for another agent' };
    return { agent: t.agent };
  }

  /** Clients with a live authorization, per agent, for Settings. */
  authorized(): { client: string; name: string; agent: string; since: number }[] {
    return (this.#db.prepare(`SELECT t.client_id, c.name, t.agent, MIN(t.created_at) AS since FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
                               WHERE t.expires_at > ? GROUP BY t.client_id, t.agent ORDER BY since`).all(this.#now()) as any[])
      .map((r) => ({ client: r.client_id, name: r.name, agent: r.agent, since: r.since }));
  }

  /** Revokes a client for an agent: its tokens stop working at once. */
  revoke(client: string, agent: string) {
    this.#record('revoked', agent);
    this.#db.prepare('DELETE FROM oauth_tokens WHERE client_id = ? AND agent = ?').run(client, agent);
    this.#db.prepare('DELETE FROM oauth_codes WHERE client_id = ? AND agent = ?').run(client, agent);
  }

  /** Revokes every client for an agent, with its waiting requests and codes (§16.29). */
  revokeAgent(agent: string) {
    this.#record('revoked', agent, 'all');
    for (const t of ['oauth_tokens', 'oauth_codes', 'oauth_requests']) this.#db.prepare(`DELETE FROM ${t} WHERE agent = ?`).run(agent);
  }
}
