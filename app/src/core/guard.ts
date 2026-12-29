// MessageGuard (SPEC §16.11): screens new messages for prompt injection
// before the AI sees them, with the portal's prompt-injection detection
// service. Off by default; the person turns it on for public rooms, and
// separately for private rooms and DMs, whose decrypted text it then sends to
// the service. A room's own setting (always, never) overrides both.
//
// Batched per sync: all new messages go in one call, clearly delimited. If
// that says safe, all are delivered. Otherwise each is checked in its own call,
// up to a per-sync limit, newest first and taking turns between authors: safe
// is delivered, suspicious is delivered with the verdict, malicious is kept
// aside for the person. A message from a flagged batch that gets no check of
// its own (the limit, the budget, an unreadable answer) is kept aside too,
// marked unchecked, and checked first at the next sync: otherwise ten decoys
// would carry an attack through unchecked (security review F4). A batch never
// checked at all (the budget ran out first) is delivered, marked unchecked:
// never marked safe.
//
// After a combined sync (§7.9) the agents' new messages are screened together
// (§18.8): one batch for all of them, split at the same size, paid as the
// first agent. Each agent keeps its own rooms' settings and its own limit of
// single checks.

import { tx, type Db } from './db.ts';
import type { Vault } from './vault.ts';
import { TransportError } from './transport.ts';

export const GUARD_SERVICE = 'prompt-injection-detect';
export const GUARD_PATH = '/v1/prompt';
/** The most text sent in one call; a larger batch is split. */
export const GUARD_BATCH_CHARS = 30_000;

/** Why a message is unchecked, when no failure says it. */
const NO_ANSWER = 'The checking service gave no usable answer.';
const OVER_LIMIT = 'It was past the limit of single checks in one sync.';

export type Verdict = 'safe' | 'suspicious' | 'malicious';
export interface Screen {
  verdict: Verdict;
  matches: { label: string; match: string }[];
  ruleset?: string;
}

/** Sends text to the screening service as `agent`, paid from its wallet; null if the answer cannot be read. */
export type Screener = (text: string, agent: string) => Promise<Screen | null>;

export interface GuardSettings {
  public: boolean;
  private: boolean;
  perSyncLimit: number;
}

/**
 * The service's answer, read defensively: its shape is its own (the catalog
 * does not pin it). The live service (ruleset inj-rules-v2.0, 2026-09-29) says
 * no_known_pattern when no rule matched, which it notes is not a promise of
 * safety; the app shows that as "no known tricks found" (§16.11).
 */
export function readScreen(data: any): Screen | null {
  if (data?.verdict === 'no_known_pattern') data = { ...data, verdict: 'safe' };
  if (!data || !['safe', 'suspicious', 'malicious'].includes(data.verdict)) return null;
  const matches = Array.isArray(data.matches)
    ? data.matches.filter((m: any) => m && typeof m.label === 'string').map((m: any) => ({ label: m.label, match: typeof m.match === 'string' ? m.match.slice(0, 200) : '' }))
    : [];
  return { verdict: data.verdict, matches, ...(typeof data.ruleset === 'string' && { ruleset: data.ruleset }) };
}

export interface GuardReport {
  calls: number;
  safe: number;
  suspicious: number;
  held: number;
  unchecked: number;
  stopped?: string;
}

/** Which rooms are checked (SQL over a rooms row `r`): the two toggles by room type, unless the room's own setting says always or never (§16.11). A room
 * whose type is not known goes by the message (a row `m`): one that came encrypted counts as private, any other as public. */
function coveredSql(s: Pick<GuardSettings, 'public' | 'private'>): string {
  const types = [...(s.public ? ["'public'"] : []), ...(s.private ? ["'private'", "'dm'"] : [])];
  return `(r.guard_mode = 'always'${types.length ? ` OR (r.guard_mode = 'default' AND COALESCE(r.type, CASE WHEN m.session IS NULL THEN 'public' ELSE 'private' END) IN (${types.join(', ')}))` : ''})`;
}

/**
 * A message still being checked (SQL over a messages row `m`): MessageGuard covers its room, it has no
 * verdict yet, and the agent has not been given it. It is stored before its check ends, so until
 * then nothing may give it to the agent, count it as ready, or notify of it.
 */
export function checkingSql(s: Pick<GuardSettings, 'public' | 'private'>): string {
  return `(m.guard IS NULL AND m.delivered = 0 AND m.author != m.agent AND m.status IN ('shown', 'decrypted') AND m.body_sealed IS NOT NULL
    AND ${roomCoveredSql(s)})`;
}

/** Whether MessageGuard checks the room of a message (SQL over a messages row `m`). */
function roomCoveredSql(s: Pick<GuardSettings, 'public' | 'private'>): string {
  return `EXISTS (SELECT 1 FROM rooms r WHERE r.agent = m.agent AND r.room = m.room AND ${coveredSql(s)})`;
}

export class MessageGuard {
  #db: Db;
  #vault: Vault;
  #screen: Screener;
  #settings: () => GuardSettings;

  constructor({ db, vault, screener, settings }: { db: Db; vault: Vault; screener: Screener; settings: () => GuardSettings }) {
    this.#db = db;
    this.#vault = vault;
    this.#screen = screener;
    this.#settings = settings;
  }

  #text(agent: string, id: string, sealed: Uint8Array): string {
    return this.#vault.openJson(`message:${agent}:${id}`, sealed).body.text as string;
  }

  #set(agent: string, id: string, guard: string, matches: Screen['matches'] = [], held = false, why: string | null = null) {
    this.#db.prepare('UPDATE messages SET guard = ?, guard_matches = ?, held = ?, guard_why = ? WHERE agent = ? AND id = ?')
      .run(guard, matches.length ? JSON.stringify(matches) : null, held ? 1 : 0, why, agent, id);
  }

  /** Screens every new message from others that MessageGuard covers, and not yet screened. */
  async screenNew(agent: string): Promise<GuardReport> {
    return (await this.screenMany([agent])).get(agent)!;
  }

  /** The messages MessageGuard covers for an agent and has not screened, oldest first, and those kept aside unchecked. */
  #candidates(agent: string, s: GuardSettings): { rows: any[]; waiting: any[] } {
    const fresh = this.#db.prepare(`SELECT m.id, m.author, m.ts, m.body_sealed, m.held FROM messages m
      WHERE m.agent = ? AND m.status = 'shown' AND ${checkingSql(s)} ORDER BY m.ts, m.id`).all(agent) as any[];
    // Kept aside last time because their flagged batch left them unchecked: they go straight to single checks.
    // Not in a room no longer checked: those stay kept aside, for the person to release (§16.11).
    const unchecked = this.#db.prepare(`SELECT m.id, m.author, m.ts, m.body_sealed FROM messages m
      WHERE m.agent = ? AND m.guard = 'unchecked' AND m.held = 1 AND m.body_sealed IS NOT NULL AND ${roomCoveredSql(s)}`).all(agent) as any[];
    // Held with no verdict: its batch was flagged, and the app quit before its own check. The batch is not asked about again.
    return { rows: fresh.filter((r) => !r.held), waiting: [...unchecked, ...fresh.filter((r) => r.held)] };
  }

  /** How many messages wait for their check, by room. */
  waiting(agent: string): Record<string, number> {
    const rows = this.#db.prepare(`SELECT m.room, COUNT(*) AS n FROM messages m WHERE m.agent = ? AND m.status = 'shown' AND ${checkingSql(this.#settings())} GROUP BY m.room`).all(agent) as any[];
    return Object.fromEntries(rows.map((r) => [r.room, r.n]));
  }

  /** Gives up on the messages still waiting for a check that cannot be made: they reach the agent marked unchecked, never safe; those from a flagged batch stay kept aside. */
  leaveUnchecked(agent: string, why: string) {
    this.#db.prepare(`UPDATE messages AS m SET guard = 'unchecked', guard_why = ? WHERE m.agent = ? AND m.status = 'shown' AND ${checkingSql(this.#settings())}`).run(why, agent);
  }

  /**
   * Screens the new messages of several agents together (§18.8): batched across them, paid as the
   * first. Each agent's own report; a refusal stops the screening for all of them.
   */
  async screenMany(agents: string[]): Promise<Map<string, GuardReport>> {
    const s = this.#settings();
    const reports = new Map(agents.map((a) => [a, { calls: 0, safe: 0, suspicious: 0, held: 0, unchecked: 0 } as GuardReport]));
    const payer = agents[0];
    type Item = { agent: string; id: string; author: string; ts: number; text: string };
    const texts: Item[] = [];
    const flagged: Item[] = [];
    for (const agent of agents) {
      const { rows, waiting } = this.#candidates(agent, s);
      for (const r of rows) texts.push({ agent, id: r.id, author: r.author, ts: r.ts, text: this.#text(agent, r.id, r.body_sealed) });
      for (const r of waiting) flagged.push({ agent, id: r.id, author: r.author, ts: r.ts, text: this.#text(agent, r.id, r.body_sealed) });
    }
    if (!texts.length && !flagged.length) return reports;

    let stopped: string | undefined;
    // A call is counted for the agents whose messages it carries.
    const call = async (text: string, items: Item[]): Promise<Screen | null | 'refused'> => {
      try {
        const r = await this.#screen(text, payer);
        for (const a of new Set(items.map((t) => t.agent))) reports.get(a)!.calls++;
        // No verdict in the answer: the messages end unchecked, and the person is told.
        if (!r) for (const t of items) reports.get(t.agent)!.stopped ??= NO_ANSWER;
        return r;
      } catch (err) {
        // Whatever went wrong, the messages get an answer: unchecked, and the person is told why.
        stopped = err instanceof TransportError ? err.message : `The check failed (${err instanceof Error ? err.message : String(err)}).`;
        for (const rep of reports.values()) rep.stopped = stopped;
        return 'refused';
      }
    };
    const verdict = (t: Item, guard: string, matches: Screen['matches'] = [], held = false, why: string | null = null) => {
      this.#set(t.agent, t.id, guard, matches, held, why);
      const r = reports.get(t.agent)!;
      if (guard === 'unchecked') r.unchecked++;
      if (guard === 'safe') r.safe++;
      if (guard === 'suspicious') r.suspicious++;
      if (held) r.held++;
    };

    // One call per batch of whole messages, each clearly delimited.
    const batches: Item[][] = [];
    for (const t of texts) {
      const last = batches.at(-1);
      const size = last ? last.reduce((n, x) => n + x.text.length + 60, 0) : Infinity;
      if (last && size + t.text.length + 60 <= GUARD_BATCH_CHARS) last.push(t);
      else batches.push([t]);
    }
    // Asked again before each call: checking turned off meanwhile stops at once, and no more text is sent.
    const covered = (t: Item) => !!this.#db.prepare(`SELECT 1 FROM messages m WHERE m.agent = ? AND m.id = ? AND ${roomCoveredSql(this.#settings())}`).get(t.agent, t.id);
    for (const all of batches) {
      // Those no longer covered go to the agent with no verdict, as in any room MessageGuard does not check.
      const batch = all.filter(covered);
      if (!batch.length) continue;
      if (stopped) {
        batch.forEach((t) => verdict(t, 'unchecked', [], false, stopped));
        continue;
      }
      const joined = batch.map((t, i) => `----- Message ${i + 1} of ${batch.length} -----\n${t.text}`).join('\n\n');
      const r = await call(joined, batch);
      if (r === 'refused' || r === null) batch.forEach((t) => verdict(t, 'unchecked', [], false, stopped ?? NO_ANSWER));
      else if (r.verdict === 'safe') batch.forEach((t) => verdict(t, 'safe'));
      else {
        // Kept before anything else is asked: if the app quits now, or the budget runs out, none of them is let through unchecked.
        tx(this.#db, () => batch.forEach((t) => this.#db.prepare('UPDATE messages SET held = 1 WHERE agent = ? AND id = ?').run(t.agent, t.id)));
        flagged.push(...batch);
      }
    }

    // Newest first, taking turns between authors, so one sender cannot use up the checks.
    const byAuthor = new Map<string, Item[]>();
    for (const t of [...flagged].sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1))) byAuthor.set(t.author, [...(byAuthor.get(t.author) ?? []), t]);
    const needSingles: Item[] = [];
    for (let round = 0; needSingles.length < flagged.length; round++) for (const list of byAuthor.values()) if (list[round]) needSingles.push(list[round]);

    // A batch that was not safe: each message on its own, up to each agent's limit.
    const singles = new Map<string, number>();
    for (const t of needSingles) {
      if (!covered(t)) continue; // stays kept aside, for the person
      const n = singles.get(t.agent) ?? 0;
      if (stopped || n >= s.perSyncLimit) {
        verdict(t, 'unchecked', [], true, stopped ?? OVER_LIMIT);
        continue;
      }
      singles.set(t.agent, n + 1);
      const r = await call(t.text, [t]);
      if (r === 'refused' || r === null) verdict(t, 'unchecked', [], true, stopped ?? NO_ANSWER);
      else if (r.verdict === 'safe') verdict(t, 'safe');
      else if (r.verdict === 'suspicious') verdict(t, 'suspicious', r.matches);
      else verdict(t, 'malicious', r.matches, true);
    }
    return reports;
  }

  /**
   * The person's "Check for prompt injection" on one message (§16.10.2), on or
   * off: a paid call from the agent's wallet. A malicious verdict on a message
   * the agent has not been given yet keeps it aside.
   */
  async checkOne(agent: string, id: string): Promise<Screen | null> {
    const m: any = this.#db.prepare('SELECT body_sealed, delivered, status FROM messages WHERE agent = ? AND id = ?').get(agent, id);
    if (!m?.body_sealed || m.status !== 'shown') throw new Error('Only a message with readable text can be checked.');
    const r = await this.#screen(this.#text(agent, id, m.body_sealed), agent);
    if (r) this.#set(agent, id, r.verdict, r.matches, r.verdict === 'malicious' && !m.delivered);
    return r;
  }

  /** The person releases a held message to the agent, or keeps it held (§16.10.2). */
  decide(agent: string, id: string, release: boolean) {
    this.#db.prepare('UPDATE messages SET held = ? WHERE agent = ? AND id = ? AND held != 0').run(release ? 0 : 2, agent, id);
  }
}
