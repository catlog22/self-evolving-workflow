import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { evolveDir } from '../common.js';

export type ExternalMutationCategory =
  | '/api/v1/sessions/external'
  | '/api/v1/kb/external'
  | '/api/v1/wiki/external'
  | '/api/v1/hook-jobs/external'
  | '/api/v1/code/external';

export interface ExternalMutationEvent {
  path: ExternalMutationCategory;
  workspace: string;
  source: 'fs-watch';
}

export interface PanelExternalWatcherOptions {
  onMutation: (event: ExternalMutationEvent) => void;
  debounceMs?: number;
  selfWriteCooldownMs?: number;
  fallbackPollMs?: number;
  watchImpl?: typeof watch;
}

type WatchSlot = 'root' | 'evolve' | 'runs' | 'hook-jobs' | 'wiki' | 'wiki-entries' | 'codegraph';

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_SELF_WRITE_COOLDOWN_MS = 500;
const DEFAULT_FALLBACK_POLL_MS = 1500;
const MAX_FALLBACK_STAT_ENTRIES = 500;

const IGNORED_SEGMENTS = new Set(['tmp', '.preview', '.git', 'node_modules']);
const IGNORED_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

const EVOLVE_FILE_CATEGORY_MAP: Readonly<Record<string, ExternalMutationCategory>> = {
  'workflow.db': '/api/v1/sessions/external',
  'workflow.db-wal': '/api/v1/sessions/external',
  'workflow.db-journal': '/api/v1/sessions/external',
  'history-signals.db': '/api/v1/sessions/external',
  'history-signals.db-wal': '/api/v1/sessions/external',
  'history-signals.db-journal': '/api/v1/sessions/external',
  'memory.db': '/api/v1/kb/external',
  'memory.db-wal': '/api/v1/kb/external',
  'memory.db-journal': '/api/v1/kb/external',
  'closeout.db': '/api/v1/wiki/external',
  'closeout.db-wal': '/api/v1/wiki/external',
  'closeout.db-journal': '/api/v1/wiki/external',
  'pending-reminders.json': '/api/v1/hook-jobs/external',
};

const CODEGRAPH_FILE_CATEGORY_MAP: Readonly<Record<string, ExternalMutationCategory>> = {
  'codegraph.db': '/api/v1/code/external',
  'codegraph.db-wal': '/api/v1/code/external',
  'codegraph.db-journal': '/api/v1/code/external',
};

const EVOLVE_SQLITE_DBS = [
  'workflow.db',
  'history-signals.db',
  'memory.db',
  'closeout.db',
] as const;

const CODEGRAPH_SQLITE_DBS = ['codegraph.db'] as const;

function sqliteBaseName(relPath: string): string | null {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.db-wal')) return lower.slice(0, -4);
  if (lower.endsWith('.db-journal')) return lower.slice(0, -8);
  if (lower.endsWith('.db')) return lower;
  return null;
}

function readHeadHex(filePath: string, length: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, 0);
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('hex') : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Computes a lightweight change fingerprint for a SQLite database and its non-empty WAL/journal sidecars.
 * Empty (0-byte) `-wal` / `-journal` files created and unlinked by read-only SQLite connections normalize
 * to `empty`, preventing read-only GET queries from triggering false external mutation loops.
 */
function computeSqliteDbFingerprint(dir: string, dbName: string): string {
  const dbPath = join(dir, dbName);
  const walPath = `${dbPath}-wal`;
  const journalPath = `${dbPath}-journal`;

  let dbPart = 'db:none';
  try {
    const st = statSync(dbPath);
    if (st.isFile()) {
      const header = st.size >= 28 ? readHeadHex(dbPath, 28).slice(48, 56) : '';
      dbPart = `db:${st.size}:${st.mtimeMs}:${header}`;
    }
  } catch {
    // missing or inaccessible
  }

  let walPart = 'wal:empty';
  try {
    const st = statSync(walPath);
    if (st.isFile() && st.size > 0) {
      const head = readHeadHex(walPath, Math.min(32, st.size));
      walPart = `wal:${st.size}:${st.mtimeMs}:${head}`;
    }
  } catch {
    // missing or inaccessible
  }

  let journalPart = 'journal:empty';
  try {
    const st = statSync(journalPath);
    if (st.isFile() && st.size > 0) {
      journalPart = `journal:${st.size}:${st.mtimeMs}`;
    }
  } catch {
    // missing or inaccessible
  }

  return `${dbPart}|${walPart}|${journalPart}`;
}

function isDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function normalizeWatchPath(filename: string | Buffer | null | undefined): string | null {
  if (filename === null || filename === undefined) return null;
  const raw = Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename);
  const normalized = raw
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '');
  return normalized || null;
}

export function isIgnoredExternalWatchPath(relPath: string): boolean {
  const segments = relPath.split('/').filter(Boolean).map(seg => seg.toLowerCase());
  if (!segments.length) return true;
  for (const segment of segments) {
    if (IGNORED_SEGMENTS.has(segment)) return true;
  }
  const base = segments[segments.length - 1]!;
  if (IGNORED_BASENAMES.has(base)) return true;
  if (base.endsWith('-shm')) return true;
  if (base.startsWith('.memory-file-locks.db')) return true;
  if (base.endsWith('.lock')) return true;
  if (base.endsWith('.tmp') || base.includes('.tmp.')) return true;
  if (base.endsWith('.swp') || base.endsWith('.swo') || base.endsWith('.part') || base.endsWith('~')) return true;
  return false;
}

export function classifyEvolveWatchFile(relPath: string | null): ExternalMutationCategory | null {
  if (!relPath) return null;
  if (isIgnoredExternalWatchPath(relPath)) return null;
  if (relPath.includes('/')) return null;
  return EVOLVE_FILE_CATEGORY_MAP[relPath.toLowerCase()] ?? null;
}

export function classifyCodeGraphWatchFile(relPath: string | null): ExternalMutationCategory | null {
  if (!relPath) return null;
  if (isIgnoredExternalWatchPath(relPath)) return null;
  if (relPath.includes('/')) return null;
  return CODEGRAPH_FILE_CATEGORY_MAP[relPath.toLowerCase()] ?? null;
}

export function categoriesForStudioAction(action: string | undefined): ExternalMutationCategory[] {
  switch (action) {
    case 'harvest-pending':
    case 'harvest-session':
      return [
        '/api/v1/wiki/external',
        '/api/v1/sessions/external',
        '/api/v1/hook-jobs/external',
        '/api/v1/kb/external',
      ];
    case 'kb-consolidate':
    case 'kb-config':
      return ['/api/v1/kb/external'];
    default:
      return [];
  }
}

export function categoriesForPanelMutationPath(
  path: string,
  body?: Record<string, unknown>,
): ExternalMutationCategory[] {
  if (path.startsWith('/api/v1/sessions')) return ['/api/v1/sessions/external'];
  if (path.startsWith('/api/v1/kb') || path.startsWith('/api/v1/conflicts') || path.startsWith('/api/v1/export')) {
    return ['/api/v1/kb/external'];
  }
  if (path.startsWith('/api/v1/wiki') || path.startsWith('/api/v1/candidates')) {
    return ['/api/v1/wiki/external', '/api/v1/kb/external'];
  }
  if (
    path.startsWith('/api/v1/hook-jobs')
    || path.startsWith('/api/v1/reminders')
    || path.startsWith('/api/v1/hooks')
  ) {
    return ['/api/v1/hook-jobs/external'];
  }
  if (path.startsWith('/api/v1/code')) return ['/api/v1/code/external'];
  if (path.startsWith('/api/v1/studio/action')) {
    const action = typeof body?.action === 'string' ? body.action : undefined;
    return categoriesForStudioAction(action);
  }
  return [];
}

function computeDirectoryFingerprint(dir: string): string {
  if (!isDirectory(dir)) return '';
  const items: string[] = [];
  const stack: Array<{ abs: string; rel: string }> = [{ abs: dir, rel: '' }];
  while (stack.length > 0 && items.length < MAX_FALLBACK_STAT_ENTRIES) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (items.length >= MAX_FALLBACK_STAT_ENTRIES) break;
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (isIgnoredExternalWatchPath(rel)) continue;
      const abs = join(current.abs, entry.name);
      try {
        const st = statSync(abs);
        items.push(`${rel}:${st.isDirectory() ? 'd' : 'f'}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        if (st.isDirectory()) {
          stack.push({ abs, rel });
        }
      } catch {
        // skip transient entries
      }
    }
  }
  return items.join('|');
}

export class PanelExternalStateWatcher {
  private workspace: string;
  private active = false;
  private readonly watchers = new Map<WatchSlot, FSWatcher>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly sqliteFingerprints = new Map<string, string>();
  private runsPollTimer: ReturnType<typeof setInterval> | null = null;
  private runsFingerprint: string | null = null;

  private readonly onMutation: (event: ExternalMutationEvent) => void;
  private readonly debounceMs: number;
  private readonly selfWriteCooldownMs: number;
  private readonly fallbackPollMs: number;
  private readonly watchImpl: typeof watch;

  constructor(initialWorkspace: string, options: PanelExternalWatcherOptions) {
    this.workspace = initialWorkspace;
    this.onMutation = options.onMutation;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.selfWriteCooldownMs = Math.max(0, options.selfWriteCooldownMs ?? DEFAULT_SELF_WRITE_COOLDOWN_MS);
    this.fallbackPollMs = Math.max(50, options.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS);
    this.watchImpl = options.watchImpl ?? watch;
  }

  getWorkspace(): string {
    return this.workspace;
  }

  isActive(): boolean {
    return this.active;
  }

  getActiveWatchCount(): number {
    return this.watchers.size;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.attachAllForCurrentWorkspace();
  }

  stop(): void {
    if (!this.active && this.watchers.size === 0 && this.debounceTimers.size === 0 && !this.runsPollTimer) {
      return;
    }
    this.active = false;
    this.teardownWatchersAndTimers();
  }

  close(): void {
    this.stop();
    this.cooldownUntil.clear();
  }

  setWorkspace(nextWorkspace: string): void {
    if (!nextWorkspace || nextWorkspace === this.workspace) return;
    this.workspace = nextWorkspace;
    if (this.active) {
      this.teardownWatchersAndTimers();
      this.attachAllForCurrentWorkspace();
    }
  }

  recordSelfMutation(workspace: string, categories: readonly ExternalMutationCategory[]): void {
    if (!categories.length) return;
    const until = Date.now() + this.selfWriteCooldownMs;
    const evolveRoot = evolveDir(workspace);
    const codegraphRoot = join(workspace, '.codegraph');
    for (const category of categories) {
      const key = this.categoryKey(workspace, category);
      this.cooldownUntil.set(key, until);
      const pending = this.debounceTimers.get(key);
      if (pending) {
        clearTimeout(pending);
        this.debounceTimers.delete(key);
      }
      if (this.active && workspace === this.workspace) {
        if (category === '/api/v1/sessions/external') {
          this.seedSqliteFingerprints(evolveRoot, ['workflow.db', 'history-signals.db']);
        } else if (category === '/api/v1/kb/external') {
          this.seedSqliteFingerprints(evolveRoot, ['memory.db']);
        } else if (category === '/api/v1/wiki/external') {
          this.seedSqliteFingerprints(evolveRoot, ['closeout.db']);
        } else if (category === '/api/v1/code/external') {
          this.seedSqliteFingerprints(codegraphRoot, CODEGRAPH_SQLITE_DBS);
        }
      }
    }
  }

  private categoryKey(workspace: string, category: ExternalMutationCategory): string {
    return `${workspace}\0${category}`;
  }

  private isSuppressed(key: string): boolean {
    const until = this.cooldownUntil.get(key);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.cooldownUntil.delete(key);
    return false;
  }

  private schedule(workspace: string, category: ExternalMutationCategory): void {
    if (!this.active || workspace !== this.workspace) return;
    const key = this.categoryKey(workspace, category);
    if (this.isSuppressed(key)) return;

    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      if (!this.active || workspace !== this.workspace) return;
      if (this.isSuppressed(key)) return;
      try {
        this.onMutation({ path: category, workspace, source: 'fs-watch' });
      } catch {
        // isolate subscriber errors
      }
    }, this.debounceMs);
    timer.unref?.();
    this.debounceTimers.set(key, timer);
  }

  private teardownWatchersAndTimers(): void {
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore close errors
      }
    }
    this.watchers.clear();
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.sqliteFingerprints.clear();
    this.stopRunsFallbackPoll();
  }

  private seedSqliteFingerprints(dir: string, dbNames: readonly string[]): void {
    for (const dbName of dbNames) {
      const key = join(dir, dbName);
      this.sqliteFingerprints.set(key, computeSqliteDbFingerprint(dir, dbName));
    }
  }

  private hasSqliteDbChanged(dir: string, relPath: string): boolean {
    const dbName = sqliteBaseName(relPath);
    if (!dbName) return true;
    const key = join(dir, dbName);
    const next = computeSqliteDbFingerprint(dir, dbName);
    const prev = this.sqliteFingerprints.get(key);
    this.sqliteFingerprints.set(key, next);
    if (prev === undefined) {
      return next !== 'db:none|wal:empty|journal:empty';
    }
    return next !== prev;
  }

  private stopRunsFallbackPoll(): void {
    if (this.runsPollTimer) {
      clearInterval(this.runsPollTimer);
      this.runsPollTimer = null;
    }
    this.runsFingerprint = null;
  }

  private detachSlot(slot: WatchSlot): void {
    const existing = this.watchers.get(slot);
    if (existing) {
      this.watchers.delete(slot);
      try {
        existing.close();
      } catch {
        // ignore close errors
      }
    }
    if (slot === 'runs') {
      this.stopRunsFallbackPoll();
    }
    if (slot === 'wiki') {
      this.detachSlot('wiki-entries');
    }
  }

  private attachAllForCurrentWorkspace(): void {
    const ws = this.workspace;
    const evolveRoot = evolveDir(ws);
    const wikiRoot = join(ws, 'wiki');
    const codegraphRoot = join(ws, '.codegraph');

    this.attachRootWatcher(ws, evolveRoot, wikiRoot, codegraphRoot);
    this.attachEvolveWatcher(ws, evolveRoot);
    this.attachRunsWatcher(ws, join(evolveRoot, 'runs'));
    this.attachHookJobsWatcher(ws, join(evolveRoot, 'hook-jobs'));
    this.attachWikiWatcher(ws, wikiRoot);
    this.attachCodeGraphWatcher(ws, codegraphRoot);
  }

  private createWatcher(
    slot: WatchSlot,
    dir: string,
    recursive: boolean,
    onEvent: (filename: string | Buffer | null | undefined) => void,
  ): boolean {
    if (!this.active || !isDirectory(dir)) return false;
    this.detachSlot(slot);
    try {
      const watcher = this.watchImpl(
        dir,
        { persistent: false, ...(recursive ? { recursive: true } : {}) },
        (_eventType, filename) => {
          if (!this.active) return;
          onEvent(filename);
        },
      );
      watcher.on('error', () => {
        this.detachSlot(slot);
      });
      this.watchers.set(slot, watcher);
      return true;
    } catch {
      return false;
    }
  }

  private attachRootWatcher(ws: string, evolveRoot: string, wikiRoot: string, codegraphRoot: string): void {
    this.createWatcher('root', ws, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      const top = rel ? rel.split('/')[0]!.toLowerCase() : null;

      if (evolveRoot !== ws && (!top || top === '.evolve')) {
        if (!this.watchers.has('evolve') && isDirectory(evolveRoot)) {
          this.attachEvolveWatcher(ws, evolveRoot, false);
          this.scanNewlyCreatedEvolveDir(ws, evolveRoot);
        } else if (this.watchers.has('evolve') && !isDirectory(evolveRoot)) {
          this.detachSlot('evolve');
          this.detachSlot('runs');
          this.detachSlot('hook-jobs');
        }
      }

      if (!top || top === 'wiki') {
        if (!this.watchers.has('wiki') && isDirectory(wikiRoot)) {
          this.attachWikiWatcher(ws, wikiRoot);
          this.schedule(ws, '/api/v1/wiki/external');
        } else if (this.watchers.has('wiki') && !isDirectory(wikiRoot)) {
          this.detachSlot('wiki');
        }
      }

      if (!top || top === '.codegraph') {
        if (!this.watchers.has('codegraph') && isDirectory(codegraphRoot)) {
          this.attachCodeGraphWatcher(ws, codegraphRoot, false);
          if (this.hasSqliteDbChanged(codegraphRoot, 'codegraph.db')) {
            this.schedule(ws, '/api/v1/code/external');
          }
        } else if (this.watchers.has('codegraph') && !isDirectory(codegraphRoot)) {
          this.detachSlot('codegraph');
        }
      }
    });
  }

  private scanNewlyCreatedEvolveDir(ws: string, evolveRoot: string): void {
    const runsDir = join(evolveRoot, 'runs');
    if (!this.watchers.has('runs') && isDirectory(runsDir)) {
      this.attachRunsWatcher(ws, runsDir);
      this.schedule(ws, '/api/v1/sessions/external');
    }
    const hookJobsDir = join(evolveRoot, 'hook-jobs');
    if (!this.watchers.has('hook-jobs') && isDirectory(hookJobsDir)) {
      this.attachHookJobsWatcher(ws, hookJobsDir);
      this.schedule(ws, '/api/v1/hook-jobs/external');
    }
    try {
      for (const name of readdirSync(evolveRoot)) {
        const category = classifyEvolveWatchFile(name);
        if (category && this.hasSqliteDbChanged(evolveRoot, name)) {
          this.schedule(ws, category);
        }
      }
    } catch {
      // ignore transient directory errors
    }
  }

  private attachEvolveWatcher(ws: string, evolveRoot: string, seedBaselines = true): void {
    const runsDir = join(evolveRoot, 'runs');
    const hookJobsDir = join(evolveRoot, 'hook-jobs');
    if (seedBaselines && isDirectory(evolveRoot)) {
      this.seedSqliteFingerprints(evolveRoot, EVOLVE_SQLITE_DBS);
    }
    this.createWatcher('evolve', evolveRoot, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      const top = rel ? rel.split('/')[0]!.toLowerCase() : null;

      if (!top || top === 'runs') {
        if (!this.watchers.has('runs') && isDirectory(runsDir)) {
          this.attachRunsWatcher(ws, runsDir);
          this.schedule(ws, '/api/v1/sessions/external');
        } else if (this.watchers.has('runs') && !isDirectory(runsDir)) {
          this.detachSlot('runs');
        }
      }

      if (!top || top === 'hook-jobs') {
        if (!this.watchers.has('hook-jobs') && isDirectory(hookJobsDir)) {
          this.attachHookJobsWatcher(ws, hookJobsDir);
          this.schedule(ws, '/api/v1/hook-jobs/external');
        } else if (this.watchers.has('hook-jobs') && !isDirectory(hookJobsDir)) {
          this.detachSlot('hook-jobs');
        }
      }

      const category = classifyEvolveWatchFile(rel);
      if (category && rel && this.hasSqliteDbChanged(evolveRoot, rel)) {
        this.schedule(ws, category);
      }
    });
  }

  private attachRunsWatcher(ws: string, runsDir: string): void {
    if (!isDirectory(runsDir)) return;
    const onRunsEvent = (filename: string | Buffer | null | undefined) => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      if (rel !== null && isIgnoredExternalWatchPath(rel)) return;
      this.schedule(ws, '/api/v1/sessions/external');
    };

    const recursiveOk = this.createWatcher('runs', runsDir, true, onRunsEvent);
    if (recursiveOk) {
      this.stopRunsFallbackPoll();
      return;
    }

    // Fallback for platforms where fs.watch({ recursive: true }) is unsupported
    this.createWatcher('runs', runsDir, false, onRunsEvent);
    this.startRunsFallbackPoll(ws, runsDir);
  }

  private startRunsFallbackPoll(ws: string, runsDir: string): void {
    this.stopRunsFallbackPoll();
    this.runsFingerprint = computeDirectoryFingerprint(runsDir);
    this.runsPollTimer = setInterval(() => {
      if (!this.active || ws !== this.workspace) {
        this.stopRunsFallbackPoll();
        return;
      }
      if (!isDirectory(runsDir)) {
        this.detachSlot('runs');
        return;
      }
      const next = computeDirectoryFingerprint(runsDir);
      if (next !== this.runsFingerprint) {
        this.runsFingerprint = next;
        this.schedule(ws, '/api/v1/sessions/external');
      }
    }, this.fallbackPollMs);
    this.runsPollTimer.unref?.();
  }

  private attachHookJobsWatcher(ws: string, hookJobsDir: string): void {
    this.createWatcher('hook-jobs', hookJobsDir, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      if (rel !== null && isIgnoredExternalWatchPath(rel)) return;
      this.schedule(ws, '/api/v1/hook-jobs/external');
    });
  }

  private attachWikiWatcher(ws: string, wikiRoot: string): void {
    if (!isDirectory(wikiRoot)) return;
    const entriesDir = join(wikiRoot, 'entries');
    const onWikiEvent = (filename: string | Buffer | null | undefined) => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      if (rel !== null && isIgnoredExternalWatchPath(rel)) return;
      this.schedule(ws, '/api/v1/wiki/external');
    };

    const recursiveOk = this.createWatcher('wiki', wikiRoot, true, onWikiEvent);
    if (recursiveOk) return;

    // Fallback: watch wiki/ and wiki/entries/ non-recursively
    this.createWatcher('wiki', wikiRoot, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      const top = rel ? rel.split('/')[0]!.toLowerCase() : null;
      if ((!top || top === 'entries') && !this.watchers.has('wiki-entries') && isDirectory(entriesDir)) {
        this.createWatcher('wiki-entries', entriesDir, false, onWikiEvent);
      }
      onWikiEvent(filename);
    });
    if (isDirectory(entriesDir)) {
      this.createWatcher('wiki-entries', entriesDir, false, onWikiEvent);
    }
  }

  private attachCodeGraphWatcher(ws: string, codegraphRoot: string, seedBaselines = true): void {
    if (seedBaselines && isDirectory(codegraphRoot)) {
      this.seedSqliteFingerprints(codegraphRoot, CODEGRAPH_SQLITE_DBS);
    }
    this.createWatcher('codegraph', codegraphRoot, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      const category = classifyCodeGraphWatchFile(rel);
      if (category && rel && this.hasSqliteDbChanged(codegraphRoot, rel)) {
        this.schedule(ws, category);
      }
    });
  }
}
