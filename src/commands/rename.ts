import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { CommandContext, ManifestEntry, UserError, ScriptObject } from '../types';
import { idToRelPath, normalizeSource } from '../sync/mapping';
import { loadManifest, saveManifest, removeEntry, upsertEntry } from '../sync/manifest';
import { assertWritablePath } from '../sync/safe-path';
import { backupObject, cleanUpScriptMarkers } from './remove';

/**
 * Sanitizes a single id segment: space, any remaining `.`, and the characters
 * `* , ; ' " \ & # < > ?` are replaced with `_`.
 */
export function sanitizeSegment(segment: string): string {
  return segment.replace(/[ .*,;'"\\&#<>?]/g, '_');
}

/**
 * Copies a script to a new id, proving the copy is byte-identical before the
 * original is backed up and deleted.
 *
 * ioBroker has no native rename or move, so both operations are copy-then-delete.
 * The verification below is the only thing preventing a partial copy from turning
 * into lost work, so it compares the actual source rather than merely asserting
 * that *something* now exists at the target id.
 */
export async function copyVerifyAndDelete(
  ctx: CommandContext,
  original: ScriptObject,
  newId: string,
): Promise<void> {
  const copy: ScriptObject = {
    ...original,
    _id: newId,
    common: {
      ...original.common,
      name: newId.slice(newId.lastIndexOf('.') + 1),
    },
  };

  await ctx.objects.createScript(copy);

  const written = await ctx.objects.getScript(newId);
  if (!written) {
    throw new UserError(
      `Copy to "${newId}" could not be read back — the original "${original._id}" was left untouched.`,
    );
  }

  const expected = normalizeSource(original.common.source ?? '');
  const actual = normalizeSource(written.common.source ?? '');
  if (expected !== actual) {
    throw new UserError(
      `Copy to "${newId}" does not match the original source ` +
        `(${expected.length} chars expected, ${actual.length} written). ` +
        `The original "${original._id}" was left untouched.`,
      'Delete the incomplete copy manually once you have checked it, then retry.',
    );
  }

  // Only now is it safe to destroy the original.
  const backupPath = await backupObject(ctx, original);
  ctx.log.info(`backup   ${backupPath}`);
  await ctx.objects.deleteObject(original._id);

  // The old id keeps its `scriptEnabled` markers unless someone removes them, and a
  // rename that quietly leaves one behind every time it runs is how a system ends up
  // with more markers than scripts.
  await cleanUpScriptMarkers(ctx, original._id);
}

/** True when both paths name the same file, as `garage.ts` and `Garage.ts` do on macOS. */
async function isSameFile(a: string, b: string): Promise<boolean> {
  try {
    const [statA, statB] = await Promise.all([fs.lstat(a), fs.lstat(b)]);
    return statA.ino === statB.ino && statA.dev === statB.dev;
  } catch {
    return false;
  }
}

/**
 * Refuses when following `id` to `newId` locally would land on a file that is already
 * there. `fs.rename` replaces its target without a word, and that file may be work that
 * was never pushed. Returns the paths to move, or undefined if the script is untracked.
 */
async function resolveLocalMove(
  ctx: CommandContext,
  entry: ManifestEntry | undefined,
  newId: string,
): Promise<{ from: string; to: string; newRelPath: string } | undefined> {
  if (!entry) return undefined;

  const newRelPath = idToRelPath(newId, entry.engineType);
  const from = path.join(ctx.scriptRoot, entry.path);
  const to = await assertWritablePath(ctx.scriptRoot, newRelPath);

  let occupied = true;
  try {
    await fs.lstat(to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    occupied = false;
  }
  if (occupied && !(await isSameFile(from, to))) {
    throw new UserError(
      `A local file already exists at "${newRelPath}".`,
      'It would be overwritten. Move it out of the way or pick a different target.',
    );
  }
  return { from, to, newRelPath };
}

/**
 * Pre-flight for `rename` and `move`. Must run before anything is written to the server:
 * afterwards the original is gone, and refusing would leave the job half done.
 */
export async function assertLocalTargetFree(
  ctx: CommandContext,
  id: string,
  newId: string,
): Promise<void> {
  const manifest = await loadManifest(ctx.root);
  await resolveLocalMove(ctx, manifest.entries[id], newId);
}

/** Moves the local file along with its script and re-keys the manifest entry. */
export async function relocateLocalFile(
  ctx: CommandContext,
  id: string,
  newId: string,
): Promise<void> {
  const manifest = await loadManifest(ctx.root, (m) => {
    ctx.log.warn(m);
  });
  const entry = manifest.entries[id];
  if (!entry) return;

  // Where the script's file really is. If it cannot be moved it stays put, and the
  // manifest has to keep saying so: pointing the entry at the new path regardless would
  // tie the script to whatever file is in the way, and the next push would upload that.
  let relPath = entry.path;
  try {
    // Checked again, not just in the pre-flight: the server round trips in between are
    // long enough for an editor to have saved something there.
    const target = await resolveLocalMove(ctx, entry, newId);
    if (target) {
      try {
        await fs.mkdir(path.dirname(target.to), { recursive: true });
        await fs.rename(target.from, target.to);
        ctx.log.result(`moved    ${entry.path} -> ${target.newRelPath}`);
      } catch (err) {
        // No local copy to move; the script simply lives at the new path from now on.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      relPath = target.newRelPath;
    }
  } catch (err) {
    ctx.log.warn(`Could not move local file, it stays at ${entry.path}: ${(err as Error).message}`);
  }

  removeEntry(manifest, id);
  upsertEntry(manifest, { ...entry, id: newId, path: relPath });
  await saveManifest(ctx.root, manifest);
}

export async function rename(
  ctx: CommandContext,
  id: string,
  newName: string,
  opts: { yes?: boolean },
): Promise<void> {
  const original = await ctx.objects.getScript(id);
  if (!original) {
    throw new UserError(
      `Script "${id}" was not found.`,
      'Run `iob-sync list` to see available ids.',
    );
  }

  const sanitized = sanitizeSegment(newName);
  if (!sanitized) {
    throw new UserError(`"${newName}" is not a usable script name.`);
  }
  const newId = id.split('.').slice(0, -1).concat(sanitized).join('.');

  if (newId === id) {
    ctx.log.info(`"${id}" already has that name — nothing to do.`);
    return;
  }

  if (await ctx.objects.getScript(newId)) {
    throw new UserError(`Script "${newId}" already exists.`, 'Pick a different name.');
  }
  await assertLocalTargetFree(ctx, id, newId);

  if (!opts.yes) {
    ctx.log.info(`Would copy   ${id}`);
    ctx.log.info(`         to  ${newId}`);
    ctx.log.info(`Would then delete the original (a backup is written first).`);
    ctx.log.info('Nothing has been changed. Re-run with --yes to confirm.');
    return;
  }

  if (ctx.dryRun) {
    ctx.log.result(`[dry-run] rename ${id} -> ${newId}`);
    return;
  }

  await copyVerifyAndDelete(ctx, original, newId);
  ctx.log.result(`rename   ${id} -> ${newId}`);

  await relocateLocalFile(ctx, id, newId);
}
