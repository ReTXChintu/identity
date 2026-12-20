// Backing up folders of files that are written once and then kept: SpendLog's
// statements and bills, Bookly's audiobooks. A dated copy of everything every
// night would be gigabytes of the same bytes, so each file is copied once, to
// <app>/files/<name>. What disappears or changes at the source stays here for
// 90 days more.
//
// A file's name in the backup is its path with the folder it came from, made
// safe for a flat folder: "statements/6af6c3.enc" -> "statements%2F6af6c3.enc".
// decodeURIComponent gives the path back when restoring.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { RETENTION_MS } from "./policy.js";

/** Remembers when each file was first found missing at the source. */
const GONE_FILE = ".gone.json";
/** Younger than this may still be being written: left for the next pass. */
const SETTLE_MS = 2 * 60_000;

export interface MirrorResult {
  /** Everything held now, kept old ones included. */
  files: number;
  bytes: number;
  copied: number;
  /** Names whose 90 days are over: removed here, for the caller to remove at the destination. */
  expired: string[];
}

/** True for what mirrorFiles made, and not its own notes or a half-written copy. */
export const isMirrored = (name: string) => !name.startsWith(".") && !name.endsWith(".part");

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    // Links and the like are nothing an app stores here.
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function sha256(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

async function readGone(file: string): Promise<Record<string, string>> {
  const text = await fs.promises.readFile(file, "utf8").catch(() => null);
  return text === null ? {} : (JSON.parse(text) as Record<string, string>);
}

/** Brings `target` up to date with the folders in `dirs` (comma-separated absolute paths). */
export async function mirrorFiles(dirs: string, target: string, now: Date): Promise<MirrorResult> {
  await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
  const held = new Map<string, fs.Stats>();
  for (const name of await fs.promises.readdir(target)) {
    if (isMirrored(name)) held.set(name, await fs.promises.stat(path.join(target, name)));
    else if (name.endsWith(".part")) await fs.promises.rm(path.join(target, name), { force: true });
  }

  const goneFile = path.join(target, GONE_FILE);
  const gone = await readGone(goneFile);
  const seen = new Set<string>();
  let copied = 0;

  for (const dir of dirs.split(",").map((d) => d.trim()).filter(Boolean)) {
    const root = path.basename(dir);
    const files = await walk(dir);
    // A folder that isn't mounted looks just like one whose files were all
    // deleted. Say so, rather than start counting down on good copies.
    if (files.length === 0 && [...held.keys()].some((n) => !(n in gone) && n.startsWith(encodeURIComponent(`${root}/`)))) {
      throw new Error(`${dir} is empty, though its files were backed up before. Is it still there?`);
    }
    for (const file of files) {
      const name = encodeURIComponent(`${root}/${path.relative(dir, file).split(path.sep).join("/")}`);
      const stat = await fs.promises.stat(file).catch(() => null);
      if (!stat) continue; // Deleted while we looked.
      seen.add(name);
      const copy = held.get(name);
      if (copy && copy.size === stat.size && Math.abs(copy.mtimeMs - stat.mtimeMs) < 1_000) continue;
      if (now.getTime() - stat.mtimeMs < SETTLE_MS) continue;

      const part = path.join(target, `${name}.part`);
      await fs.promises.copyFile(file, part);
      await fs.promises.chmod(part, 0o600);
      if ((await sha256(part)) !== (await sha256(file))) throw new Error(`${name} read back differently from the original`);
      if (copy) {
        // The earlier version may be the good one.
        const old = `${name}~${now.toISOString().slice(0, 16).replace(":", "-")}`;
        await fs.promises.rename(path.join(target, name), path.join(target, old));
        held.set(old, copy);
        gone[old] = now.toISOString();
      }
      await fs.promises.utimes(part, stat.atime, stat.mtime);
      await fs.promises.rename(part, path.join(target, name));
      held.set(name, stat);
      copied += 1;
    }
  }

  const expired: string[] = [];
  for (const name of held.keys()) {
    if (seen.has(name)) {
      delete gone[name];
      continue;
    }
    gone[name] ??= now.toISOString();
    if (now.getTime() - Date.parse(gone[name]) <= RETENTION_MS.daily) continue;
    await fs.promises.rm(path.join(target, name), { force: true });
    delete gone[name];
    expired.push(name);
  }
  for (const name of expired) held.delete(name);
  await fs.promises.writeFile(`${goneFile}.part`, JSON.stringify(gone), { mode: 0o600 });
  await fs.promises.rename(`${goneFile}.part`, goneFile);

  let bytes = 0;
  for (const stat of held.values()) bytes += stat.size;
  return { files: held.size, bytes, copied, expired };
}
