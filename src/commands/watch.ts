/**
 * `iob-sync watch` — pushes local edits to the server as they happen, and
 * (with `--pull`) writes remote edits back to disk as they happen.
 *
 * Echo suppression is the crux of this file: pushing a script causes the
 * javascript adapter to write `compiled`/`sourceHash` back onto the same object,
 * which produces a second `objectChange` carrying source we already have. If
 * that were pulled, and the resulting file change pushed, the two would echo each
 * other forever.
 *
 * The guard is the manifest's `baseHash`, which every push and pull sets to the
 * source both sides now hold: a side still equal to it has not changed, so there is
 * nothing to carry over. Two things make that sound. Events run strictly one at a
 * time, so none is judged against a baseline another is about to replace. And remote
 * events only say *that* a script changed; what it contains is read when the event's
 * turn comes, because by then the copy it carried may be out of date.
 */

import chokidar from 'chokidar';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { CommandContext, Manifest, ScriptObject } from '../types';
import { findByPath, loadManifest, saveManifest, upsertEntry } from '../sync/manifest';
import {
  extensionToEngineType,
  hashSource,
  idToRelPath,
  isEditableEngineType,
  normalizeSource,
  relPathToId,
} from '../sync/mapping';
import { safeWriteFile } from '../sync/safe-path';
import { matchesPattern } from '../sync/scan';

export interface WatchOptions {
  pattern?: string;
  pull?: boolean;
  /**
   * Debounce window for local file events. Only set by tests, which would
   * otherwise have to sleep past the 300 ms default for every assertion.
   */
  debounceMs?: number;
}

/**
 * A running watch. `watch()` returns once everything is subscribed rather than
 * blocking until Ctrl+C: waiting for a signal is a CLI concern (see `cli.ts`),
 * and a watch that could only be stopped by a signal was untestable — which
 * mattered, because the echo-suppression logic below is what stands between a
 * bug and an infinite push loop against a live house.
 */
export interface WatchHandle {
  /** Stops watching and releases the watcher and subscription. Idempotent. */
  stop(): Promise<void>;
}

const DEBOUNCE_MS = 300;
const SCRIPT_PATTERN = 'script.js.*';
const SKIP_DIR_NAMES = new Set(['node_modules', '.iobroker-sync', '.iobroker']);

function isIgnoredPath(relPath: string): boolean {
  const segments = relPath.split(path.sep);
  return segments.some((seg) => seg.startsWith('.') || SKIP_DIR_NAMES.has(seg));
}

function matches(value: string, id: string, pattern?: string): boolean {
  return matchesPattern(value, pattern) || matchesPattern(id, pattern);
}

export async function watch(ctx: CommandContext, opts: WatchOptions): Promise<WatchHandle> {
  const debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;

  /**
   * Read afresh for every event rather than held in memory: a `push`, `pull` or
   * `rename` run in another terminal moves the baseline too, and judging by an old one
   * would misread an edit as "unchanged" — then save the old manifest over the new.
   */
  const readManifest = (): Promise<Manifest> =>
    loadManifest(ctx.root, (m) => {
      ctx.log.warn(m);
    });

  let queue: Promise<void> = Promise.resolve();
  /** Runs `task` once everything queued before it is done. Never rejects. */
  function enqueue(label: string, task: () => Promise<void>): void {
    queue = queue.then(async () => {
      if (stopped) return;
      try {
        await task();
      } catch (err) {
        ctx.log.error(`${label}: ${(err as Error).message}`);
      }
    });
  }

  async function pushFile(relPath: string): Promise<void> {
    const abs = path.join(ctx.scriptRoot, relPath);
    let raw: string;
    try {
      raw = await fs.readFile(abs, 'utf8');
    } catch {
      // File was removed or is unreadable; watch never deletes remote scripts.
      return;
    }

    const localSource = normalizeSource(raw);
    const localHash = hashSource(localSource);

    const engineType = extensionToEngineType(relPath);
    if (!engineType) return;
    if (!matches(relPath, relPathToId(relPath), opts.pattern)) return;

    if (!isEditableEngineType(engineType)) {
      ctx.log.warn(`${relPath}: Blockly/Rules content is generated; skipping watch-push.`);
      return;
    }

    const manifest = await readManifest();
    const entry = findByPath(manifest, relPath);
    if (localHash === entry?.baseHash) {
      // Unchanged since the last sync: our own write from a pull, or a save without an
      // edit. Pushing it anyway would revert whatever changed on the server meanwhile.
      return;
    }
    const id = entry ? entry.id : relPathToId(relPath);

    const remoteScript = await ctx.objects.getScript(id);
    const remoteHash = remoteScript ? hashSource(remoteScript.common.source ?? '') : undefined;

    // The local side has changed, so any remote change is a conflict. Without a manifest
    // entry there is no baseline, and `undefined` differs from every hash — so a file
    // that merely shares its id with a script already on the server counts as changed on
    // both sides. That is deliberate: nothing records that the two are related, and
    // pushing would replace a live script nobody has looked at.
    if (remoteHash !== undefined && remoteHash !== localHash && remoteHash !== entry?.baseHash) {
      ctx.log.warn(
        entry
          ? `${relPath}: conflict with remote changes; not pushing. Resolve with diff/pull --force.`
          : `${relPath}: conflict — "${id}" already exists on the server and was never synced with this file; not pushing. Resolve with pull --force or push --force.`,
      );
      return;
    }

    if (ctx.dryRun) {
      ctx.log.result(`push  ${relPath} (dry-run)`);
      return;
    }

    try {
      if (remoteScript) {
        await ctx.objects.extendScript(id, { source: localSource, engineType });
      } else {
        await ctx.objects.ensureFolders(id);
        const name = path.basename(relPath, path.extname(relPath));
        const obj: ScriptObject = {
          _id: id,
          type: 'script',
          common: {
            name,
            source: localSource,
            engineType,
            engine: ctx.config.defaultInstance,
            enabled: false,
            expert: true,
          },
          native: {},
        };
        await ctx.objects.createScript(obj);
      }
    } catch (err) {
      ctx.log.error(`${relPath}: push failed: ${(err as Error).message}`);
      return;
    }

    upsertEntry(manifest, {
      id,
      path: relPath,
      engineType,
      engine:
        entry?.engine ?? (remoteScript ? remoteScript.common.engine : ctx.config.defaultInstance),
      enabled: entry?.enabled ?? (remoteScript ? remoteScript.common.enabled : false),
      baseHash: localHash,
      lastSync: new Date().toISOString(),
    });
    await saveManifest(ctx.root, manifest);

    ctx.log.result(`push  ${relPath}`);
  }

  function scheduleFile(absPath: string): void {
    const relPath = path.relative(ctx.scriptRoot, absPath).split(path.sep).join('/');
    if (isIgnoredPath(relPath)) return;
    if (!extensionToEngineType(relPath)) return;

    const existing = debounceTimers.get(relPath);
    if (existing) clearTimeout(existing);
    debounceTimers.set(
      relPath,
      setTimeout(() => {
        debounceTimers.delete(relPath);
        enqueue(relPath, () => pushFile(relPath));
      }, debounceMs),
    );
  }

  async function applyRemoteChange(id: string): Promise<void> {
    const obj = await ctx.objects.getScript(id);
    if (!obj) return; // deleted, or never a script; watch does not delete local files

    const engineType = obj.common.engineType ?? '';
    const source = normalizeSource(obj.common.source ?? '');
    const remoteHash = hashSource(source);

    const manifest = await readManifest();
    const entry = manifest.entries[id];
    if (remoteHash === entry?.baseHash) {
      // The source has not changed since the last sync: the echo of our own push, the
      // adapter's compiled/sourceHash update after it, or a change to another field.
      return;
    }

    const relPath = entry ? entry.path : idToRelPath(id, engineType);
    if (!matches(relPath, id, opts.pattern)) return;

    if (!isEditableEngineType(engineType)) {
      ctx.log.warn(
        `${relPath}: Blockly/Rules content changed remotely; skipping auto-pull (generated content).`,
      );
      return;
    }

    const abs = path.join(ctx.scriptRoot, relPath);
    let localHash: string | undefined;
    try {
      const localRaw = await fs.readFile(abs, 'utf8');
      localHash = hashSource(normalizeSource(localRaw));
    } catch (err) {
      // Only a missing file is free to be written. One that exists but cannot be read
      // may hold work we would be destroying unseen.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      localHash = undefined;
    }

    // As in pushFile: no manifest entry means no baseline, so a file that was already
    // sitting at this path is a conflict rather than something to write over.
    if (localHash !== undefined && localHash !== entry?.baseHash && localHash !== remoteHash) {
      ctx.log.warn(
        entry
          ? `${relPath}: remote changed but local also has unsaved changes; not overwriting (conflict).`
          : `${relPath}: remote changed but a local file that was never synced is already there; not overwriting (conflict).`,
      );
      return;
    }

    if (ctx.dryRun) {
      ctx.log.result(`pull  ${relPath} (dry-run)`);
      return;
    }

    await safeWriteFile(ctx.scriptRoot, relPath, source);

    upsertEntry(manifest, {
      id,
      path: relPath,
      engineType,
      engine: obj.common.engine,
      enabled: obj.common.enabled,
      baseHash: remoteHash,
      lastSync: new Date().toISOString(),
    });
    await saveManifest(ctx.root, manifest);

    ctx.log.result(`pull  ${relPath}`);
  }

  const watcher = chokidar.watch(ctx.scriptRoot, {
    ignoreInitial: true,
    ignored: (p: string) => {
      const relPath = path.relative(ctx.scriptRoot, p);
      return relPath !== '' && isIgnoredPath(relPath);
    },
  });

  watcher.on('add', scheduleFile);
  watcher.on('change', scheduleFile);
  watcher.on('error', (err) => ctx.log.error(`watcher error: ${err.message}`));

  // chokidar only starts reporting events once its initial scan completes. Returning
  // before that (and telling the user we are watching) silently drops any edit saved
  // in the gap, which on a large script root is not a small window.
  await new Promise<void>((resolve, reject) => {
    watcher.once('ready', resolve);
    watcher.once('error', reject);
  });

  let subscribed = false;
  if (opts.pull) {
    await ctx.socket.subscribeObjects(SCRIPT_PATTERN, (id, obj) => {
      if (obj?.type !== 'script') return;
      enqueue(id, () => applyRemoteChange(id));
    });
    subscribed = true;
  }

  ctx.log.info(
    `Watching "${ctx.scriptRoot}" for changes${opts.pull ? ' (pulling remote changes too)' : ''}.`,
  );

  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;

    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();

    try {
      await watcher.close();
    } catch {
      // ignore
    }

    if (subscribed) {
      try {
        await ctx.socket.unsubscribeObjects(SCRIPT_PATTERN);
      } catch {
        // ignore
      }
    }

    // The socket itself is closed by whoever built the context (`withContext`
    // in cli.ts), so it is deliberately left alone here.
  }

  return { stop };
}
