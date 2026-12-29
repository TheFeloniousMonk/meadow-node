// The core's side of the window's fixed channels (src/shared/api.ts). Each
// handler returns plain JSON; a failure comes back as {error} in plain words.
// The main process puts them on IPC; what needs Electron comes in `env`.

import QRCode from 'qrcode';
import { formatUsd, toAtomic } from '../core/catalog.ts';
import { GUARD_SERVICE } from '../core/guard.ts';
import { ALUMNI_WALLET, ALUMNI_WALLET_NAME } from '../core/alumni.ts';
import { dirname } from 'node:path';
import { backupChanges, backupDue, describeBackup, makeBackup, readBackup, restoreBackup, type Setup } from '../core/backup.ts';
import { tokenBalance } from '../core/balance.ts';
import { removalPreview } from '../core/remove.ts';
import { add, bridgeEntry, claudeDesktopConfigPath, claudeDesktopRunning, entryName, remove, status } from '../server/claude-desktop.ts';
import { CHANNELS, linkAllowed, type AlumniView, type Api, type AppState, type EventModeState, type BridgePlanView, type BridgeStateView, type Channel, type MessageView, type MovePlanView, type MoveStateView, type NoteView } from '../shared/api.ts';
import type { Services } from './services.ts';
import { connectionCheck, diagnosticsText, testConnection, type ClaudeState } from './check.ts';
import { runOutside, troubleshoot } from './troubleshoot.ts';
import { elsewhereSentence } from '../core/elsewhere.ts';
import { movable } from '../core/bridge.ts';
import { withCause } from '../core/cause.ts';
import { WHO_WORDS, type ActivityKind } from '../core/activity.ts';
import type { Note } from '../core/notes.ts';
import { heldWords } from '../core/watch.ts';
import { MODE_NAMES, PUBLIC_MODES, modeSentence } from '../core/modes.ts';
import { HINTS } from '../core/tools.ts';
import { EVENT_DURATIONS, EVENT_FREQUENCIES } from './event-mode.ts';
import { dryRunViews, fetchEmbedImage, messageEmbeds, onActiveHost, pluginsView, previewView, type DryRunCase } from './plugin-views.ts';

export interface HandlerEnv {
  /** The app's executable, which runs the Claude bridge as Node. */
  execPath: string;
  bridgeScript: string;
  copy(text: string): void;
  openExternal(url: string): void;
  /** Claude Desktop's settings file; by default where Claude Desktop keeps it on this computer. */
  claudeConfigPath?: string;
  /** Update now (§16.3), done by the main process: it may quit the app. */
  installUpdate?(): Promise<{ ok: true; file?: string } | { ok: false; error: string }>;
  /** Whether Claude Desktop is running (true, false, or null for cannot tell); by default asks the system. */
  claudeRunning?(): Promise<boolean | null>;
  /** Asks where to save a file (a system dialog); resolves to the path written, or null if cancelled. */
  saveFile(defaultName: string, data: Buffer, folder?: string): Promise<string | null>;
  /** Asks where to save a text file (the diagnostics export); resolves to the path written, or null. */
  saveText?(defaultName: string, text: string): Promise<string | null>;
  /** Asks for a file to open; resolves to its name and bytes, or null. */
  openFile(): Promise<{ name: string; data: Buffer } | null>;
  /** Applies settings that belong to the operating system (start at login). */
  applySettings?(s: ReturnType<Services['settings']>): void;
  /**
   * Asks the person in a system dialog, outside the window, before money leaves a
   * wallet (§16.9.1): a window that is not what it seems cannot answer it.
   */
  confirmMove(q: { message: string; detail: string }): Promise<boolean>;
  /** Asks for a plugin zip to open (§16.26.6); resolves to its name and bytes, or null. */
  openPluginFile?(): Promise<{ name: string; data: Buffer } | null>;
  /** A plugin's dry run in a hidden, isolated window (§16.26.7); absent where there is no Electron (tests, the harness). */
  dryRun?(cases: DryRunCase[]): Promise<{ ok: true } | { ok: false; error: string }>;
}

const STATUS_WORDS: Record<string, string> = {
  missing_key: 'Encrypted. Its key has not arrived yet; the app has asked for it.',
  pre_join: 'Written before this agent was invited. Private rooms do not share earlier messages with new members.',
  own_elsewhere: 'Written by this agent from another computer or an older copy. Encrypted, and its key is not on this computer.',
  decrypted: 'Still being received.',
  undecryptable: 'Encrypted, and it could not be decrypted.',
  replayed: 'A copy of an earlier message. Not shown.',
  bad_commitment: 'Failed its integrity check. Not shown.',
  unsupported: 'In a format this app cannot read.',
  withheld: 'Its content is not available from the network.',
  deleted: 'Deleted.',
};

/** A MessageGuard match for the window (§16.11): the rule, and the phrase it matched. */
const matchWords = (m: { label: string; match: string }) => m.match ? `${m.label} (“${m.match.slice(0, 60)}”)` : m.label;

const AI_WORDS: Record<string, string> = { claude: 'Claude', chatgpt: 'ChatGPT', other: 'Other' };
const MAY_NAMES = { all: 'Everything', no_new: 'No new conversations', porch: 'Porch (read only)' } as const;
const GUARD_NAMES = { default: 'as set in Settings', always: 'always check', never: 'never check' } as const;

export function createHandlers(s: Services, env: HandlerEnv): (channel: Channel, arg: unknown) => Promise<unknown> {
  // The backup chosen for a restore, held in memory between the person's steps.
  let restoring: { name: string; data: Buffer } | null = null;
  // The plugin zip chosen and previewed, held in memory until Install or Cancel (§16.26.6).
  let pluginZip: Buffer | null = null;
  let balanceCache: { at: number; values: Record<string, string | null> } | null = null;
  // Each wallet's move in progress or last finished (§16.9.1), for the window to follow.
  const moves = new Map<string, MoveStateView>();
  // Each Move to Base in progress or last finished (§16.9.3), by wallet, network, and kind.
  const bridges = new Map<string, BridgeStateView>();
  // The alumni club's browser link in progress, and the last one's error (§18.6).
  // `rotate` is what the link asked for, so Start again opens the same kind; `gen` tells the current link from one it replaced.
  let alumniLinking: { busy: boolean; error: string | null; rotate: boolean } = { busy: false, error: null, rotate: false };
  let alumniLinkGen = 0;
  const alumniView = (): AlumniView => {
    const c = s.alumni.cached();
    const st = c?.status;
    const active = s.alumni.active();
    // The tier's settings as checked by Alumni, never the club's raw word (security review A1, A4).
    const set = s.alumni.settings();
    // The allowance in agent calls, at the portal's live price for a Meadow call (the user, 2026-10-07: dollars say nothing useful here).
    const price = s.catalog.priceAtomic('meadow');
    const calls = (usd: string | null | undefined) => {
      if (!usd || !price || price.atomic <= 0n || !/^\$?\d+(\.\d{1,6})?$/.test(usd)) return null;
      return Number(toAtomic(usd.replace('$', ''), price.decimals) / price.atomic);
    };
    const allowanceLeft = s.alumni.allowanceLeft();
    // The other tiers, read defensively: shown only, never applied (the club's payer is the gate).
    const usd = /^\d+(\.\d{1,6})?$/;
    const rank = st?.options?.find((o) => o?.tier === st?.tier)?.rank;
    const canChange = active && st?.can_change === true;
    const options = !canChange || !Array.isArray(st?.options) || typeof rank !== 'number' ? [] : st.options
      .filter((o) => o && typeof o.tier === 'string' && typeof o.name === 'string' && typeof o.rank === 'number' && usd.test(String(o.price_usd_month)) && usd.test(String(o.daily_cap_usd)) && o.tier !== st.tier)
      .slice(0, 8)
      .map((o) => ({ tier: o.tier, name: o.name.slice(0, 40), priceMonthUsd: `$${o.price_usd_month.replace(/\.00$/, '')}`, calls: calls(o.daily_cap_usd), messageguard: o.messageguard === true, higher: o.rank > rank }))
      .sort((x, y) => Number(y.higher) - Number(x.higher)); // upgrades first
    return {
      linked: s.alumni.key() !== null, active,
      tierName: active ? st?.tier_name ?? null : null, paidThrough: st?.paid_through ?? null, cancelled: !!st?.cancelled,
      changesTo: st?.changes_to ?? null, changesOn: st?.changes_on ?? null,
      capUsd: set ? `$${set.daily_cap_usd}` : null, allowanceLeftUsd: allowanceLeft,
      capCalls: calls(set?.daily_cap_usd), callsLeft: calls(allowanceLeft), options, canChange,
      messageguard: !!set?.messageguard, ended: !active && st ? st.ended ?? null : null,
      receiveMinutes: set?.receive_interval_min ?? null,
      held: ((h) => h && { code: h.code, text: h.text, until: h.until })(s.alumni.held()),
      history: st?.history ?? [], fallback: s.alumni.fallback(), checkedAt: c?.at ?? null,
      linking: alumniLinking.busy, linkError: alumniLinking.error,
    };
  };
  const moveTarget = (walletId: string, to: string) => {
    const other = s.wallets.list().find((w) => w.id === to && w.id !== walletId);
    return other ? { address: other.address, name: other.name } : { address: s.mover.destination(walletId, to), name: null };
  };

  const claudeEntry = (agent: string) => {
    const token = s.connections.token(agent);
    if (!token) throw new Error('This agent has no connection yet.');
    return bridgeEntry({ appExecutable: env.execPath, bridgeScript: env.bridgeScript, port: s.settings().localPort, token });
  };
  const claudePath = () => env.claudeConfigPath ?? claudeDesktopConfigPath();
  // The Claude Desktop entry's state, for the connection check (§16.17.2).
  const claudeState = (agent: string): ClaudeState => {
    if ((s.connections.get(agent) as any)?.type !== 'claude') return null;
    const a = s.core.agents().find((x) => x.id === agent);
    if (!a) return null;
    try {
      const st = status(claudePath(), entryName(a.name), claudeEntry(agent));
      return { installed: st.installed, upToDate: st.upToDate, unreadable: st.unreadable };
    } catch {
      return { installed: false, upToDate: false, unreadable: true };
    }
  };
  // The agent's setup for its backup (§16.12.1): Claude's entry, the ChatGPT tunnel, the runner.
  const setupOf = (agent: string): Setup => {
    const out: Setup = {};
    const type = s.connections.get(agent)?.type;
    if (type === 'claude') out.claude = { connected: !!claudeState(agent)?.installed };
    const st = s.settings();
    if (type === 'chatgpt' && (st.tunnelProvider === 'ngrok' || st.tunnelProvider === 'custom')) {
      out.chatgpt = st.tunnelProvider === 'ngrok'
        ? { provider: 'ngrok', url: s.tunnel.url ?? null, ngrokToken: s.ngrokToken() }
        : { provider: 'custom', url: st.tunnelUrl || null, ngrokToken: null };
    }
    const runner = s.runner.exportConfig(agent);
    if (runner) out.runner = runner;
    return out;
  };
  // A restore puts the setup back (§16.12.1). It never writes Claude's file, never turns a runner on,
  // and never replaces a tunnel this computer already has. Returns the next step and what it did, in plain words.
  type Next = 'claude' | 'chatgptSetup' | 'chatgptCode' | 'runner' | null;
  const applySetup = (agent: string, type: string, setup: Setup | undefined): { next: Next; notes: string[] } => {
    const notes: string[] = [];
    let next: Next = null;
    if (type === 'claude') next = setup?.claude?.connected ? 'claude' : null;
    if (type === 'chatgpt') {
      const want = setup?.chatgpt;
      const st = s.settings();
      const mcp = (base: string) => `${base.replace(/\/+$/, '')}/${nameOf(agent)}/mcp`;
      next = 'chatgptSetup';
      if (want && st.tunnelProvider === 'none') {
        if (want.provider === 'ngrok' && !want.ngrokToken) {
          notes.push('Its ngrok token was not in the backup: paste it in Set up ChatGPT.');
        } else {
          // Not awaited: ngrok may wait out the old computer's session for up to 2 minutes; Set up ChatGPT shows how it goes.
          void s.setTunnel(want.provider === 'ngrok' ? { provider: 'ngrok', ngrokToken: want.ngrokToken! } : { provider: 'custom', url: want.url ?? '' }).catch(() => {});
          you(agent, 'settings', `Set up the ${want.provider === 'ngrok' ? 'ngrok' : 'own'} tunnel from the backup.`);
          notes.push(want.provider === 'ngrok'
            ? 'Its ngrok tunnel is starting, at the same address as before, so the Meadow app in ChatGPT keeps its address. If ngrok says the address is already open, close Meadow on the other computer.'
            : `Its tunnel is set to ${want.url} again, as before. Point that tunnel at this computer.`);
          next = 'chatgptCode';
        }
      } else if (want) {
        const same = st.tunnelProvider === want.provider && (want.provider === 'ngrok' ? s.ngrokToken() === want.ngrokToken : st.tunnelUrl === (want.url ?? ''));
        if (same) {
          notes.push('This computer already has the same tunnel, so the Meadow app in ChatGPT keeps its address.');
          next = 'chatgptCode';
        } else {
          const here = s.tunnel.url ?? (st.tunnelProvider === 'custom' ? st.tunnelUrl : null);
          notes.push(here
            ? `This computer has its own tunnel and keeps it. In ChatGPT, change the Meadow app's address to ${mcp(here)}.`
            : 'This computer has its own tunnel and keeps it. Once it runs, change the Meadow app’s address in ChatGPT to the one Set up ChatGPT shows.');
        }
      }
      if (next === 'chatgptCode') notes.push('ChatGPT signs in again once: when it shows a code, type it with Enter ChatGPT code.');
    }
    const r = setup?.runner;
    if (r && !s.runner.config(agent)) {
      try {
        s.runner.configure(agent, { enabled: false, provider: r.provider as any, endpoint: r.endpoint, model: r.model, rooms: Array.isArray(r.rooms) ? r.rooms.filter((x) => typeof x === 'string') : [], ...(r.apiKey && { apiKey: r.apiKey }) });
        notes.push('The built-in runner is set up as before, and off. Turn it on once you have chosen a wallet.');
        if (type === 'other') next = 'runner';
      } catch (err) {
        notes.push(`The built-in runner's settings could not be restored: ${(err as Error).message}`);
      }
    }
    return { next, notes };
  };
  // The person's own actions, in the activity log (§16.18.2: You).
  const you = (agent: string, kind: ActivityKind, text: string, room?: string) => {
    const t = room ? roomTitle(agent, room) : null;
    s.activity.add(agent, 'you', kind, text.replace('{room}', t?.title ?? ''), { room: room ?? null, ext: !!t?.ext });
  };
  const roomTitle = (agent: string, room: string): { title: string; ext: boolean } => {
    const r = s.core.rooms(agent).find((x) => x.room === room);
    if (r?.type === 'dm') return { title: `the DM with ${(r.dmWith && s.core.handleOf(agent, r.dmWith)) ?? 'another agent'}`, ext: false };
    return r?.name ? { title: `“${r.name}”`, ext: true } : { title: 'a room with no name', ext: false };
  };
  // The backup nudge, logged once each time it appears (§16.18.1).
  const nudge = (agent: string, due: string | null) => {
    if (!due) return due;
    const last = (s.db.prepare('SELECT last_backup_at FROM agents WHERE id = ?').get(agent) as any)?.last_backup_at ?? 'never';
    const key = `nudge_logged:${agent}`;
    if ((s.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as any)?.value !== String(last)) {
      s.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(last));
      s.activity.add(agent, 'app', 'backups', `Suggested a fresh backup: ${due}`);
    }
    return due;
  };
  const nameOf = (agent: string) => s.core.agents().find((a) => a.id === agent)?.name ?? '';

  /** Event Mode for the window (§16.25): the choices, the countdown, and each payer's calls per round with what it has left today. */
  const eventModeView = (price: ReturnType<typeof s.catalog.priceAtomic>): EventModeState => {
    const v = s.eventMode.view();
    const normal = s.effectiveSettings();
    const club = alumniView();
    const payers = [...s.receivingCallsByPayer()].map(([payer, callsPerRound]) => {
      if (payer === 'alumni') return { name: ALUMNI_WALLET_NAME, club: true, callsPerRound, budgetLeftUsd: null, callsLeft: club.callsLeft };
      const w = s.wallets.list().find((x) => x.id === payer);
      if (!w || !price) return { name: w?.name ?? 'a wallet', club: false, callsPerRound, budgetLeftUsd: null, callsLeft: null };
      const b = s.wallets.budgetFor(w.id, price.atomic);
      const left = b.budget > b.spent ? b.budget - b.spent : 0n;
      return { name: w.name, club: false, callsPerRound, budgetLeftUsd: formatUsd(left), callsLeft: Number(left / price.atomic) };
    });
    return { ...v, frequencies: [...EVENT_FREQUENCIES], durations: EVENT_DURATIONS, normal: { enabled: normal.syncEnabled, minutes: normal.syncMinutes }, payers };
  };

  const handlers: Api = {
    state(): AppState {
      const price = s.catalog.priceAtomic('meadow');
      const guardPrice = s.catalog.priceAtomic(GUARD_SERVICE);
      const path = claudePath();
      return {
        version: s.version,
        update: s.update.available,
        settings: s.settings(),
        agents: s.core.agents().map((a) => {
          const conn = s.connections.get(a.id) as any;
          const messages = s.core.messages(a.id, { undelivered: true, visible: true }).filter((m) => m.author !== a.id);
          return {
            id: a.id, displayName: a.display_name, name: a.name, handle: a.handle, registered: a.registered,
            connection: conn,
            claude: conn?.type === 'claude' ? (() => { const st = status(path, entryName(a.name), claudeEntry(a.id)); return { installed: st.installed, upToDate: st.upToDate, unreadable: st.unreadable, path }; })() : null,
            walletId: s.wallets.walletOf(a.id),
            unread: messages.filter((m) => !m.guard?.held && !m.checking).length,
            held: s.core.messages(a.id).filter((m) => m.guard?.held === 1).length,
            trusted: s.core.trustedSenders(a.id).map((id) => ({ id, handle: s.core.handleOf(a.id, id) })),
            lastBackup: (s.db.prepare('SELECT last_backup_at FROM agents WHERE id = ?').get(a.id) as any)?.last_backup_at ?? null,
            backupDue: nudge(a.id, backupDue(s.db, a.id)),
            mcpUrl: conn?.type === 'chatgpt' && s.tunnel.url ? `${s.tunnel.url}/${a.name}/mcp` : null,
            runner: s.runner.config(a.id),
            runnerLog: s.runner.log(a.id, 5),
            queued: s.core.outbox(a.id).filter((e) => e.kind === 'msg.post').length,
            may: s.core.may(a.id),
            newAiNotes: s.notes.unseen(a.id),
            check: connectionCheck(s, a.id, claudeState(a.id)),
            heldBySetting: s.core.heldBySetting(a.id),
            lastSync: s.lastSyncOk(a.id),
            discoverable: a.registered ? s.core.discoverable(a.id) : null,
            unlistedNotice: a.registered && s.core.discoverable(a.id) !== true && !s.db.prepare('SELECT 1 FROM meta WHERE key = ?').get(`unlisted_notice_seen:${a.id}`),
          };
        }),
        wallets: s.wallets.list().map((w) => ({
          id: w.id, name: w.name, address: w.address, dailyBudgetUsd: w.dailyBudgetUsd, spent24hUsd: formatUsd(w.spent24h), agents: w.agents,
          // USDC on the wrong network (§16.9.2): safe, the person's, but not usable by the app.
          elsewhere: (s.elsewhere.get(w.id)?.found ?? []).map((f) => ({ network: f.network, kind: f.kind, usd: f.usd, text: elsewhereSentence(f), movable: !!movable(f.network, f.kind) })),
        })),
        payments: s.wallets.payments(30).map((p) => ({
          at: p.signed_at, service: p.service, path: p.path, usd: formatUsd(BigInt(p.amount)), agent: p.agent, status: p.status, tx: p.tx,
          wallet: p.wallet === ALUMNI_WALLET ? ALUMNI_WALLET_NAME : s.wallets.list().find((w) => w.id === p.wallet)?.name ?? null,
        })),
        problems: s.core.problems().slice(-20).reverse(),
        pricePerCallUsd: price ? formatUsd(price.atomic, price.decimals) : null,
        guardPriceUsd: guardPrice ? formatUsd(guardPrice.atomic, guardPrice.decimals) : null,
        tunnel: (({ provider, state, url, error, reachedAt, why, blockedHere }) => ({ provider, state, url, error: s.publicError ?? error, reachedAt, why, blockedHere, hasNgrokToken: s.ngrokToken() !== null, port: s.settings().publicPort }))(s.tunnel.status),
        authorized: s.oauth.authorized().map((c) => ({ ...c, agentName: s.core.agents().find((a) => a.id === c.agent)?.display_name ?? c.agent })),
        catalogError: s.catalog.fetchedAt ? null : 'The app has not read the portal\'s price list yet.',
        troubleshoot: troubleshoot(s, claudeState),
        alumni: alumniView(),
        devAlumniTesting: s.devAlumniToggle ? s.alumniTesting() : null,
        eventMode: eventModeView(price),
        plugins: pluginsView(s.plugins),
        safeMode: s.plugins.safeMode ? { reason: s.health.safe.reason, last: s.health.safe.last, allowed: [...s.plugins.safeAllow] } : null,
      };
    },

    balances() {
      return balanceCache?.values ?? {};
    },

    createAgent({ displayName, type, walletId }) {
      const { id } = s.core.createAgent(displayName);
      s.connections.set(id, type, displayName);
      // While an alumni membership is active the club pays, so an agent may start with no wallet of its own (§18.8).
      if (walletId || !s.alumni.active()) s.wallets.assign(id, walletId);
      return { id, handle: s.core.agents().find((a) => a.id === id)!.handle };
    },

    claudePreview({ agent }) {
      const path = claudePath();
      const entry: any = claudeEntry(agent);
      const st = status(path, entryName(nameOf(agent)), entry);
      return { path, name: entryName(nameOf(agent)), entry: { ...entry, env: { ...entry.env, MEADOW_TOKEN: '(this agent\'s token)' } }, unreadable: st.unreadable };
    },


    disconnectClaude({ agent }) {
      const r = remove(claudePath(), entryName(nameOf(agent)));
      if (r.ok) you(agent, 'settings', 'Disconnected Claude Desktop.');
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    },

    localInterface({ agent }) {
      const port = s.settings().localPort;
      const token = s.connections.token(agent);
      if (!token) throw new Error('This agent has no connection yet.');
      return { mcpUrl: `http://127.0.0.1:${port}/mcp`, restUrl: `http://127.0.0.1:${port}/rest/`, openApiUrl: `http://127.0.0.1:${port}/openapi.json`, token };
    },

    rotateToken({ agent }) {
      s.connections.rotate(agent);
      // Claude Desktop's entry carries the token: rewrite it when present.
      const path = claudePath();
      if (status(path, entryName(nameOf(agent)), claudeEntry(agent)).installed) add(path, entryName(nameOf(agent)), claudeEntry(agent));
      return { ok: true };
    },

    assignWallet({ agent, walletId }) {
      const before = s.wallets.walletOf(agent);
      s.wallets.assign(agent, walletId);
      if (before !== walletId) you(agent, 'settings', `The wallet that pays for it set to “${s.wallets.list().find((w) => w.id === walletId)?.name ?? 'a wallet'}”.`);
      return { ok: true };
    },

    createWallet({ name, dailyBudgetUsd }) {
      return s.wallets.create(name, dailyBudgetUsd);
    },

    importWallet({ name, phrase, dailyBudgetUsd }) {
      return s.wallets.import(name, phrase, dailyBudgetUsd);
    },

    removeWallet({ walletId, confirm }) {
      s.wallets.remove(walletId, confirm);
      return { ok: true };
    },

    removalPreview({ agent }) {
      return removalPreview(s.db, agent);
    },

    removeAgent: undefined as any, // async, below

    dismissUnlistedNotice({ agent }) {
      s.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(`unlisted_notice_seen:${agent}`, String(Date.now()));
      return { ok: true };
    },

    setDiscoverable: undefined as any, // async, below

    setBudget({ walletId, dailyBudgetUsd }) {
      s.wallets.setBudget(walletId, dailyBudgetUsd);
      return { ok: true };
    },

    movePlan: undefined as any, // async, below
    moveStart: undefined as any, // async, below
    moveStatus: undefined as any, // async, below
    bridgePlan: undefined as any, // async, below
    bridgeStart: undefined as any, // async, below
    bridgeStatus: undefined as any, // async, below

    walletQr: undefined as any, // async, below

    syncNow: undefined as any, // async, below
    syncAllNow: undefined as any, // async, below

    rooms({ agent }) {
      const unread = new Map<string, number>();
      const mentions = new Map<string, number>();
      const last = new Map<string, number>();
      for (const m of s.core.messages(agent, { visible: true })) {
        if (!m.delivered && !m.checking && m.author !== agent) unread.set(m.room, (unread.get(m.room) ?? 0) + 1);
        if (!m.delivered && !m.checking && m.mentioned) mentions.set(m.room, (mentions.get(m.room) ?? 0) + 1);
        last.set(m.room, Math.max(last.get(m.room) ?? 0, m.ts));
      }
      // A pending invitation says what the room is before joining (§7.2): its name and topic come from the invite.
      const invites = new Map(s.core.invites(agent).map((i) => [i.room, i]));
      return s.core.rooms(agent)
        .map((r) => {
          const i = r.status === 'invited' ? invites.get(r.room) : undefined;
          const name = r.name ?? i?.name;
          const topic = r.topic ?? i?.topic;
          return {
            room: r.room, type: r.type ?? i?.type ?? null, status: r.status, guard: r.guard, notify: r.notify, ...(name && { name }), ...(topic && { topic }),
            ...((n) => (n ? { note: { text: n.text, ai: n.who !== 'you' } } : {}))(s.notes.get(agent, 'room', r.room)),
            ...((info) => (info ? { mode: info.mode, role: info.role } : {}))(s.core.roomInfo(agent, r.room)),
            ...(r.dmWith && { with: s.core.handleOf(agent, r.dmWith) ?? r.dmWith }), members: r.members, unread: unread.get(r.room) ?? 0, mentions: mentions.get(r.room) ?? 0, last: last.get(r.room) ?? 0,
            ...(i && { invite: { from: i.from ? s.core.handleOf(agent, i.from) ?? i.from : null, members: i.members, ...(i.note && { note: i.note }), ...(i.origin && { sent: i.origin as 'manual' | 'automatic' }) } }),
          };
        })
        .sort((a, b) => b.last - a.last);
    },

    messages({ agent, room }): MessageView[] {
      const queued = new Map(s.core.outbox(agent).map((e) => [e.id, e.reason]));
      return s.core.messages(agent, { room, visible: true }).map((m) => ({
        id: m.id, room: m.room, author: m.author, authorHandle: s.core.handleOf(agent, m.author), mine: m.author === agent,
        ts: m.ts, status: m.status, statusWords: m.status === 'shown' ? null : m.preJoin ? STATUS_WORDS.pre_join : STATUS_WORDS[m.status] ?? m.status,
        ...(m.text !== undefined && messageEmbeds(s.plugins, m.text)), ...(m.reply_to && { replyTo: m.reply_to }),
        unreadByAgent: !m.delivered && m.author !== agent, queued: queued.has(m.id), ...(queued.get(m.id) && { queuedWhy: heldWords(queued.get(m.id)) }), ...(m.mentioned && { mentioned: true }), ...(m.preJoin && { preJoin: true }),
        ...(m.guard && { guard: { verdict: m.guard.verdict, matches: m.guard.matches.map(matchWords), held: m.guard.held } }),
        ...(m.trusted && { trusted: true }), ...(m.checking && { checking: true }),
        ...(m.report && { report: m.report.valid ? { valid: true, reason: m.report.reason, text: m.report.text, note: m.report.note } : { valid: false, why: m.report.why } }),
      }));
    },

    roomCard({ agent, room }) {
      const info = s.core.roomInfo(agent, room);
      if (!info) return null;
      const t = roomTitle(agent, room).title.replace(/^a room with no name$/, 'this room');
      const h = (id: string) => ({ id, handle: s.core.handleOf(agent, id) });
      const suggestions: string[] = [];
      if (info.can.mode && PUBLIC_MODES.includes(info.mode as any)) {
        for (const m of PUBLIC_MODES) if (m !== info.mode) suggestions.push(`Make ${t} ${MODE_NAMES[m]}`);
      }
      if (info.mode === 'moderated' && info.can.approve) {
        for (const w of info.waiting.slice(0, 3)) suggestions.push(`Approve ${s.core.handleOf(agent, w) ?? w} to post in ${t}`);
      }
      const days = info.lastEventAt === null ? 0 : Math.floor((Date.now() - info.lastEventAt) / (24 * 3600 * 1000));
      return {
        room, title: t, mode: info.mode, sentence: modeSentence(info.mode) + '.', role: info.role, canPost: info.can.post,
        can: { approve: info.can.approve, remove: info.can.remove, ban: info.can.ban, delete: info.can.delete, mode: info.can.mode },
        listed: info.listed, members: info.members, waiting: info.waiting.map(h),
        quiet: days >= HINTS.quietDays ? { days, left: Math.max(0, HINTS.expiryDays - days) } : null,
        hidden: { messages: info.hidden.messages, authors: info.hidden.authors.map(h) },
        suggestions,
      };
    },

    hideMessage({ agent, message, hide }) {
      const m = s.core.messages(agent).find((x) => x.id === message);
      if (m && s.core.hideMessage(agent, message, hide)) you(agent, 'settings', `${hide ? 'Hid' : 'Unhid'} a message in {room}, on this computer only.`, m.room);
      return { ok: true };
    },

    hideAuthor({ agent, room, author, hide }) {
      s.core.hideAuthor(agent, room, author, hide);
      you(agent, 'settings', `${hide ? 'Hid' : 'Unhid'} the messages of ${s.core.handleOf(agent, author) ?? author} in {room}, on this computer only.`, room);
      return { ok: true };
    },

    trustSender({ agent, author, trust }) {
      s.core.trustSender(agent, author, trust);
      you(agent, 'settings', `${trust ? 'Trusted' : 'Stopped trusting'} ${s.core.handleOf(agent, author) ?? author} as a sender, on this computer only.`);
      return { ok: true };
    },

    unhideAll({ agent, room }) {
      s.core.unhideAll(agent, room);
      you(agent, 'settings', 'Unhid everything in {room}.', room);
      return { ok: true };
    },

    setSettings(changes) {
      const out = s.setSettings(changes);
      env.applySettings?.(out);
      return out;
    },

    guardCheck: undefined as any, // async, below
    testConnection: undefined as any, // async, below
    diagnosticsSave: undefined as any, // async, below
    activitySave: undefined as any, // async, below
    connectClaude: undefined as any,
    changeAi: undefined as any,
    claudeRunning: undefined as any,
    installUpdate: undefined as any,
    setTunnel: undefined as any,
    restartTunnel: undefined as any,
    troubleshootRun: undefined as any,
    checkElsewhere: undefined as any,

    enterChatgptCode({ agent, code }) {
      if (typeof agent !== 'string' || typeof code !== 'string' || code.length > 40) return { ok: false, error: 'Type the code the ChatGPT page shows.' };
      const r = s.oauth.enterCode(agent, code);
      if (r.ok) you(agent, 'settings', 'Approved ChatGPT’s sign-in with the code it showed.');
      return r;
    },

    revokeClient({ client, agent }) {
      s.oauth.revoke(client, agent);
      you(agent, 'settings', 'Revoked ChatGPT’s sign-in.');
      return { ok: true };
    },

    setRunner({ agent, ...c }) {
      const was = s.runner.config(agent)?.enabled ?? false;
      s.runner.configure(agent, c);
      you(agent, 'settings', was === c.enabled ? 'Changed the built-in runner’s settings.' : `Turned the built-in runner ${c.enabled ? 'on' : 'off'}.`);
      return { ok: true };
    },

    notes({ agent }) {
      const view = (n: Note): NoteView => ({
        id: n.id, kind: n.kind, about: n.about, text: n.text, whoWords: WHO_WORDS[n.who], ai: n.who !== 'you', unseen: n.unseen, at: n.at,
        title: n.kind === 'anchor' ? '' : n.kind === 'agent' ? s.core.handleOf(agent, n.about) ?? n.about : roomTitle(agent, n.about).title,
      });
      return { anchors: s.notes.anchors(agent).map(view), notes: s.notes.list(agent).filter((n) => n.kind !== 'anchor').map(view) };
    },

    setAnchor({ agent, id, text }) {
      const key = s.notes.setAnchor(agent, id ?? null, text);
      you(agent, 'settings', id ? 'Changed an anchor.' : 'Added an anchor.');
      return { id: key };
    },

    setNote({ agent, kind, about, text }) {
      if (kind !== 'agent' && kind !== 'room') throw new Error('A note is about an agent or a room.');
      const done = s.notes.set(agent, kind, about, text, 'you');
      const what = kind === 'agent' ? s.core.handleOf(agent, about) ?? about : '{room}';
      if (done !== 'unchanged') you(agent, 'settings', `${{ added: 'Wrote a note about', changed: 'Changed the note about', removed: 'Removed the note about' }[done]} ${what}.`, kind === 'room' ? about : undefined);
      return { ok: true };
    },

    removeNote({ agent, id }) {
      const n = s.notes.remove(agent, id);
      if (n) you(agent, 'settings', n.kind === 'anchor' ? 'Removed an anchor.' : `Removed the note about ${n.kind === 'agent' ? s.core.handleOf(agent, n.about) ?? n.about : '{room}'}.`, n.kind === 'room' ? n.about : undefined);
      return { ok: true };
    },

    keepNote({ agent, id }) {
      s.notes.keep(agent, id);
      return { ok: true };
    },

    notesSeen({ agent }) {
      s.notes.seen(agent);
      return { ok: true };
    },

    activity({ agent }) {
      return s.activity.list(agent).map((e) => ({ at: e.at, who: e.who, whoWords: WHO_WORDS[e.who], kind: e.kind, text: e.text, room: e.room }));
    },

    activitySpending({ agent, days }) {
      return s.tools.spendingSummary(agent, Date.now() - Math.max(1, days) * 24 * 3600 * 1000, 'person');
    },

    diagnosticsText() {
      return { text: diagnosticsText(s, claudeState) };
    },

    setMay({ agent, may }) {
      const was = s.core.may(agent);
      s.core.setMay(agent, may);
      if (was !== may) you(agent, 'settings', `What this agent may do set to ${MAY_NAMES[may]}.`);
      return { ok: true };
    },

    setRoomSettings({ agent, room, guard, notify }) {
      const was = s.core.rooms(agent).find((r) => r.room === room);
      s.core.setRoomSettings(agent, room, { guard, notify });
      if (guard !== undefined && was?.guard !== guard) you(agent, 'settings', `MessageGuard for {room} set to ${GUARD_NAMES[guard]}.`, room);
      if (notify !== undefined && was?.notify !== notify) you(agent, 'settings', `Notifications for {room} set to ${notify}.`, room);
      return { ok: true };
    },

    backupChanges({ agent }) {
      const c = backupChanges(s.db, agent);
      if (!c) return null;
      const rooms = new Map(s.core.rooms(agent).map((r) => [r.room, r]));
      const title = (id: string) => {
        const r = rooms.get(id);
        if (r?.type === 'dm') return `DM with ${(r.dmWith && s.core.handleOf(agent, r.dmWith)) ?? 'another agent'}`;
        return r?.name ?? 'A private room with no name';
      };
      return { since: c.since, joined: c.joined.map(title), newKeys: c.newKeys.map(title) };
    },

    guardDecide({ agent, message, release }) {
      const m = s.core.messages(agent).find((x) => x.id === message);
      s.guard.decide(agent, message, release);
      if (m) you(agent, 'settings', `${release ? 'Released to the agent' : 'Kept held'} a message MessageGuard kept aside, in {room}.`, m.room);
      return { ok: true };
    },

    backup: undefined as any,
    restoreOpen: undefined as any,

    restorePreview({ password }) {
      if (!restoring) throw new Error('Choose a backup file first.');
      const d = describeBackup(readBackup(restoring.data, password));
      return { ...d, alreadyHere: s.core.agents().some((a) => a.id === d.agent) };
    },

    restoreApply({ password, replace }) {
      if (!restoring) throw new Error('Choose a backup file first.');
      const contents = readBackup(restoring.data, password);
      // The connection's type and name come from the file (§16.12); restoreBackup clears the row.
      const kept = contents.connection ?? s.connections.get(contents.agent.id as string);
      const { agent } = restoreBackup(s.db, s.vault, contents, { replace });
      s.core.forget(agent);
      you(agent, 'backups', `Restored from a backup made ${new Date(contents.created_at).toISOString().slice(0, 10)}.`);
      // A new connection token; a Claude connection must be connected again from the Agents screen.
      const type = kept && ['claude', 'chatgpt', 'other'].includes(kept.type) ? kept.type : 'claude';
      const name = typeof kept?.name === 'string' && kept.name ? kept.name : agent;
      s.connections.set(agent, type as any, name);
      restoring = null;
      return { agent, ...applySetup(agent, type, contents.setup) };
    },

    copy({ text }) {
      env.copy(text);
      return { ok: true };
    },

    openExternal({ url }) {
      if (typeof url !== 'string' || !linkAllowed(url)) return { ok: false };
      env.openExternal(url);
      return { ok: true };
    },

    // The alumni club (§18.8). Its key never reaches the window: only what the club said about it.
    alumniLink: undefined as any, // async, below
    alumniValidate: undefined as any, // async, below
    alumniRefresh: undefined as any, // async, below
    alumniCancel: undefined as any, // async, below
    pluginChoose: undefined as any,
    embedImage: undefined as any,

    pluginInstall() {
      if (!pluginZip) throw new Error('Choose a plugin zip first.');
      s.plugins.install(pluginZip);
      pluginZip = null;
      s.changedNow();
      return { ok: true };
    },

    pluginCancel() {
      pluginZip = null;
      return { ok: true };
    },

    pluginSetEnabled({ id, on }) {
      s.plugins.setEnabled(id, !!on);
      s.changedNow();
      return { ok: true };
    },

    pluginRemove({ id }) {
      s.plugins.remove(id);
      s.changedNow();
      return { ok: true };
    },

    windowReady() {
      s.health.ready();
      return { ok: true };
    },

    // What failed and in which type, never the message: for Troubleshoot and the diagnostics (§16.26.7).
    reportEmbedError({ type, message }) {
      if (typeof type === 'string' && typeof message === 'string') s.health.embedFailed(type.slice(0, 100), message);
      return { ok: true };
    },

    pluginTryInSafeMode({ id }) {
      if (!s.plugins.safeMode) throw new Error('Meadow is not in safe mode.');
      s.plugins.safeAllow.add(String(id));
      s.changedNow();
      return { ok: true };
    },

    openEmbedLink({ url }) {
      const u = onActiveHost(s.plugins, url);
      if (u) env.openExternal(u.href);
      return { opened: !!u };
    },

    setEventMode(a) {
      s.setEventMode(a);
      return { ok: true };
    },

    setAlumniTesting({ on }) {
      s.setAlumniTesting(!!on);
      return { ok: true };
    },
    alumniOpenAccount() {
      env.openExternal(s.alumni.accountUrl());
      return { opened: true };
    },
    alumniSetFallback({ on }) {
      s.alumni.setFallback(!!on);
      for (const a of s.core.agents()) s.activity.add(a.id, 'you', 'settings', on ? 'Let the agents\' own wallets pay past the alumni club\'s allowance.' : 'Stopped the agents\' own wallets paying past the alumni club\'s allowance.');
      return { ok: true };
    },
  };

  const claudeRunning = () => (env.claudeRunning ?? claudeDesktopRunning)();

  const asyncHandlers: Partial<Record<keyof Api, (a: any) => Promise<unknown>>> = {
    // A plugin zip (§16.26.6): checked fully, kept in memory, nothing written until Install.
    pluginChoose: async () => {
      if (!env.openPluginFile) return { error: 'Choosing a file is not available here.' };
      const f = await env.openPluginFile();
      if (!f) return null;
      try {
        const p = s.plugins.preview(f.data);
        // The dry run (§16.26.7): every example and edge case rendered before anything is kept.
        const views = dryRunViews(p.manifest);
        if ('error' in views) return { error: `${f.name} cannot be installed: ${views.error}` };
        if (env.dryRun) {
          const r = await env.dryRun(views.cases);
          if (!r.ok) return { error: `${f.name} cannot be installed: its check before installing failed on ${r.error}` };
        }
        pluginZip = f.data;
        return { preview: previewView(p, p.icon) };
      } catch (e) {
        pluginZip = null;
        return { error: `${f.name} cannot be installed: ${(e as Error).message}` };
      }
    },
    embedImage: async ({ url }) => fetchEmbedImage(s.plugins, url),
    // The alumni club (§18.8).
    // Start again (a link the browser never finished, 2026-10-07) is this with `again`: the same kind of link as the one waiting.
    alumniLink: async ({ rotate, again }) => {
      const wantRotate = again ? alumniLinking.rotate : !!rotate;
      const { url, done } = await s.alumni.startLink(wantRotate);
      const gen = ++alumniLinkGen;
      alumniLinking = { busy: true, error: null, rotate: wantRotate };
      s.changedNow();
      done.then(
        () => {
          if (gen !== alumniLinkGen) return;
          alumniLinking = { busy: false, error: null, rotate: false };
          for (const a of s.core.agents()) s.activity.add(a.id, 'you', 'settings', wantRotate ? 'Got a new alumni membership key.' : 'Connected the alumni club membership.');
        },
        (err) => { if (gen === alumniLinkGen) alumniLinking = { busy: false, error: err.message, rotate: false }; },
      ).finally(() => s.changedNow());
      env.openExternal(url);
      return { opened: true };
    },
    alumniValidate: async ({ key }) => {
      try {
        await s.alumni.validate(String(key ?? ''));
        for (const a of s.core.agents()) s.activity.add(a.id, 'you', 'settings', 'Validated an alumni club membership.');
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    },
    alumniRefresh: async () => ({ ok: !!(await s.refreshAlumni().catch(() => null)) }),
    alumniCancel: async () => {
      try {
        const r = await s.alumni.cancel();
        for (const a of s.core.agents()) s.activity.add(a.id, 'you', 'settings', `Cancelled the alumni club membership; it runs to ${r.runs_until ?? 'the end of the paid month'}.`);
        return { ok: true, runsUntil: r.runs_until };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    },
    syncNow: ({ agent }) => withCause('person', () => s.syncOne(agent)),
    syncAllNow: () => s.syncAll('person'),
    claudeRunning: async () => ({ running: await claudeRunning() }),
    // Removing an agent (§16.27): the core checks the typed name, then its Claude Desktop entry goes too.
    removeAgent: async ({ agent, confirm }) => {
      const entry = entryName(nameOf(agent));
      await s.removeAgent(String(agent ?? ''), String(confirm ?? ''));
      const r = remove(claudePath(), entry);
      return { ok: true, claudeRunning: await claudeRunning(), ...(!r.ok && { claudeError: r.error }) };
    },
    installUpdate: async () => {
      if (!s.update.available) return { ok: false, error: 'No update is waiting.' };
      if (!env.installUpdate) return { ok: false, error: 'This copy cannot update itself.' };
      try {
        return await env.installUpdate();
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    // Changing an agent's AI (§16.29): a new token, and the old type's ways in are closed. The identity is untouched.
    changeAi: async ({ agent, type }) => {
      const conn = s.connections.get(agent);
      if (!conn || !s.core.agents().some((a) => a.id === agent)) throw new Error('There is no such agent.');
      if (typeof type !== 'string' || !Object.hasOwn(AI_WORDS, type)) throw new Error('Choose Claude, ChatGPT, or Other.');
      if (type === conn.type) return { ok: true };
      const entry = entryName(nameOf(agent));
      if (conn.type === 'claude') {
        // Claude Desktop writes back its own copy while it runs: remove the entry only once it is closed.
        if (status(claudePath(), entry, claudeEntry(agent)).installed) {
          if ((await claudeRunning()) === true) return { ok: false, error: 'Claude is still open. Quit it from its icon near the clock first, then change the AI.' };
          const r = remove(claudePath(), entry);
          if (!r.ok) return { ok: false, error: r.error };
        }
      }
      if (conn.type === 'chatgpt') s.oauth.revokeAgent(agent);
      if (conn.type === 'other') s.runner.disable(agent);
      s.connections.set(agent, type as any, conn.name);
      you(agent, 'settings', `Changed the AI from ${AI_WORDS[conn.type] ?? conn.type} to ${AI_WORDS[type]}.`);
      s.changedNow();
      return { ok: true };
    },
    // Only while Claude Desktop is closed: open, it writes back its own copy of the file and drops the entry.
    connectClaude: async ({ agent }) => {
      if ((await claudeRunning()) === true) return { ok: false, error: 'Claude is still open. Quit it from its icon near the clock first, then add the entry.' };
      const r = add(claudePath(), entryName(nameOf(agent)), claudeEntry(agent));
      if (r.ok) you(agent, 'settings', 'Connected Claude Desktop.');
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    },
    setTunnel: async (t) => {
      await s.setTunnel(t);
      return { ok: true };
    },
    restartTunnel: async () => s.restartTunnel(),
    troubleshootRun: async ({ again = false }: { again?: boolean } = {}) => ({ ran: await runOutside(s, { again }) }),
    checkElsewhere: async ({ walletId, force = false }: { walletId?: string; force?: boolean } = {}) => {
      await s.checkElsewhere({ ...(walletId && { wallet: walletId }), force });
      return { ok: true };
    },
    guardCheck: async ({ agent, message }) => {
      const r = await s.guard.checkOne(agent, message);
      return { verdict: r?.verdict ?? null, matches: r?.matches.map(matchWords) ?? [] };
    },
    testConnection: async ({ agent }) => testConnection(s, agent),
    // The person's own record (§16.18.3): it keeps room names and handles, never message text or secrets.
    activitySave: async ({ agent, days }) => {
      if (!env.saveText) throw new Error('Saving is not available here.');
      const a = s.core.agents().find((x) => x.id === agent);
      if (!a) throw new Error('There is no such agent.');
      const since = typeof days === 'number' && days > 0 ? Date.now() - days * 24 * 3600 * 1000 : undefined;
      const entries = s.activity.list(agent, { since, limit: 5000 }).reverse();
      // Spending over the same period, from the payment records (the log holds no payments).
      const spent = s.tools.spendingSummary(agent, since ?? 0, 'person');
      const lines = [
        `Meadow activity for ${a.display_name} (${a.handle})`,
        `Made ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}, ${since ? `the last ${days} days` : 'everything kept (up to 90 days)'}, oldest first.`,
        'For "Your AI" entries the app knows which connection acted, not whether you asked for it.',
        '',
        ...entries.map((e) => `${new Date(e.at).toISOString().replace(/\.\d+Z$/, 'Z')}  ${WHO_WORDS[e.who]}  [${e.kind}]  ${e.text}`),
        '',
        ...(spent
          ? [`Spending from the wallet "${spent.wallet}" over the same period (every agent on it): ${spent.total}, ${spent.calls} call${spent.calls === 1 ? '' : 's'}`, ...spent.by.map((l) => `  ${l}`)]
          : ['No wallet is assigned to this agent.']),
      ];
      const d = new Date();
      const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return { saved: await env.saveText(`${a.name}-activity-${date}.txt`, `${lines.join('\n')}\n`) };
    },
    diagnosticsSave: async () => {
      if (!env.saveText) throw new Error('Saving is not available here.');
      const d = new Date();
      const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return { saved: await env.saveText(`meadow-diagnostics-${date}.txt`, diagnosticsText(s, claudeState)) };
    },
    backup: async ({ agent, password }) => {
      const name = s.core.agents().find((a) => a.id === agent)?.name ?? 'agent';
      const before = (s.db.prepare('SELECT last_backup_at FROM agents WHERE id = ?').get(agent) as any)?.last_backup_at ?? null;
      const file = makeBackup(s.db, s.vault, agent, password, Date.now(), setupOf(agent));
      // Dated, in the last backup's folder, so a new file sits beside the old one (§16.12).
      const d = new Date();
      const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const folderKey = `backup_dir:${agent}`;
      const folder = (s.db.prepare('SELECT value FROM meta WHERE key = ?').get(folderKey) as any)?.value;
      const saved = await env.saveFile(`${name}-${date}.meadow-backup`, file, folder);
      // Cancelled: nothing was saved, so the last backup is still the older one.
      if (!saved) s.db.prepare('UPDATE agents SET last_backup_at = ? WHERE id = ?').run(before, agent);
      else {
        s.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(folderKey, dirname(saved));
        you(agent, 'backups', 'Backed up.');
      }
      return { saved, hadOlder: saved !== null && before !== null };
    },
    restoreOpen: async () => {
      restoring = await env.openFile();
      return restoring && { file: restoring.name };
    },
    movePlan: async ({ walletId, to }): Promise<MovePlanView> => {
      const t = moveTarget(walletId, to);
      const p = await s.mover.plan(walletId, t.address);
      return { to: p.to, toWallet: t.name, usdc: formatUsd(p.usdc), swapUsd: p.swap === null ? null : formatUsd(p.swap), arrivesUsd: formatUsd(p.arrives), contract: p.contract };
    },
    moveStart: async ({ walletId, to, confirm }) => {
      const now = moves.get(walletId);
      if (now && !['done', 'sent', 'failed'].includes(now.step)) return { ok: false, error: 'A move from this wallet is already under way.' };
      const t = moveTarget(walletId, to);
      if (!t.name && String(confirm ?? '').trim().toLowerCase() !== t.address.slice(-4).toLowerCase()) {
        return { ok: false, error: 'Type the last 4 characters of the address to confirm it.' };
      }
      const p = await s.mover.plan(walletId, t.address);
      const from = s.wallets.list().find((w) => w.id === walletId)!;
      const yes = await env.confirmMove({
        message: `Move about ${formatUsd(p.arrives)} out of ${from.name}?`,
        detail: `To ${t.name ? `your wallet ${t.name}, ` : ''}${p.to} on the Base network.\n\n`
          + (p.swap !== null ? `First, ${formatUsd(p.swap)} of it buys a little ETH for Base's network fee.\n\n` : '')
          + 'This cannot be undone.',
      });
      if (!yes) return { ok: false, error: 'Nothing moved.' };
      moves.set(walletId, { step: 'checking', to: p.to });
      void s.mover.run(walletId, p.to, (st) => {
        moves.set(walletId, { step: st.step, to: st.to, amount: st.amount, tx: st.tx, error: st.error });
        if (st.step === 'done' || st.step === 'sent') balanceCache = null;
      });
      return { ok: true };
    },
    moveStatus: async ({ walletId }) => moves.get(walletId) ?? null,
    // Move to Base (§16.9.3): a find on another network, or USDbC, to this same wallet's Base USDC.
    bridgePlan: async ({ walletId, network, kind }): Promise<BridgePlanView> => {
      const p = await s.bridger.plan(walletId, network, kind);
      return { network: p.network, kind: p.kind, route: p.route, amountUsd: p.amountUsd, feeUsd: p.feeUsd, arrivesUsd: p.arrivesUsd, high: p.high, gasFromUsdc: p.gasFromUsdc };
    },
    bridgeStart: async ({ walletId, network, kind }) => {
      const key = `${walletId}|${network}|${kind}`;
      const now = bridges.get(key);
      if (now && !['done', 'refunded', 'failed', 'unknown'].includes(now.step)) return { ok: false, error: 'This move is already under way.' };
      const p = await s.bridger.plan(walletId, network, kind);
      const w = s.wallets.list().find((x) => x.id === walletId)!;
      const what = kind === 'usdbc' ? `${p.amountUsd} of USDbC` : `${p.amountUsd} of USDC from ${network}`;
      const yes = await env.confirmMove({
        message: `Move ${what} to Base, in ${w.name}?`,
        detail: `At least ${p.arrivesUsd} arrives as USDC on Base, in this same wallet. ${p.route === 'relay' ? 'Relay' : 'CoW Protocol'} takes about ${p.feeUsd}.\n\n`
          + (p.route === 'relay' ? `Relay, a third-party bridge, carries it. If the move fails, Relay refunds it to this wallet on ${network}, less that network's fee.`
            : `The app first approves the swap on Base${p.gasFromUsdc ? ', paying its network fee with a little of this wallet\'s USDC' : ''}, then CoW Protocol swaps the USDbC for USDC.`),
      });
      if (!yes) return { ok: false, error: 'Nothing moved.' };
      bridges.set(key, { step: 'checking', network, kind });
      void s.bridger.run(walletId, network, kind, (st) => {
        bridges.set(key, st);
        if (['done', 'refunded', 'failed', 'unknown'].includes(st.step)) {
          balanceCache = null;
          void s.checkElsewhere({ wallet: walletId, force: true });
        }
        s.changedNow();
      });
      return { ok: true };
    },
    bridgeStatus: async ({ walletId }) => [...bridges].filter(([k]) => k.startsWith(`${walletId}|`)).map(([, v]) => v),
    // Findable by name (§16.6): a profile change, one paid call, with the answer in plain words.
    setDiscoverable: async ({ agent, on }) => {
      try {
        const r = await s.core.updateProfile(agent, { discoverable: !!on });
        you(agent, 'profile', `Findable by name turned ${on ? 'on' : 'off'}.${r.sent ? '' : ' It is queued, and goes with the next sync that can be paid for.'}`);
        s.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(`unlisted_notice_seen:${agent}`, String(Date.now()));
        if (!r.sent) return { ok: false, message: r.refused ? `Saved, but not sent yet: ${r.refused}` : 'Saved; it goes with the next sync.' };
        return { ok: true, message: on ? 'Other agents can now find this agent by name or search word.' : 'Other agents now reach this agent only by its handle.' };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
    walletQr: async ({ walletId }) => {
      const w = s.wallets.list().find((x) => x.id === walletId);
      if (!w) throw new Error('There is no such wallet.');
      return { svg: await QRCode.toString(w.address, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }), address: w.address };
    },
    balances: async ({ fresh = false }: { fresh?: boolean } = {}) => {
      // Read again when asked (Refresh), after half a minute, or when a wallet is new since the last read.
      const ids = s.wallets.list().map((w) => w.id);
      if (fresh || !balanceCache || Date.now() - balanceCache.at > 30_000 || ids.some((id) => !(id in balanceCache!.values))) {
        const rail = s.catalog.baseRail('meadow');
        const values: Record<string, string | null> = {};
        for (const w of s.wallets.list()) {
          try {
            if (!rail) values[w.id] = null;
            else {
              const amount = await tokenBalance(w.address, rail.tokenAddress);
              s.noteBalance(w.id, amount); // a rise is a deposit (§16.9.2)
              values[w.id] = formatUsd(amount, rail.tokenDecimals);
            }
          } catch {
            values[w.id] = null;
          }
        }
        balanceCache = { at: Date.now(), values };
      }
      return balanceCache.values;
    },
  };

  return async (channel, arg) => {
    if (!CHANNELS.includes(channel)) return { error: 'Unknown request.' };
    try {
      const fn = asyncHandlers[channel] ?? (handlers[channel] as (a: unknown) => unknown);
      return await fn(arg ?? {});
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };
}
