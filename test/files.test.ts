// Folders copied file by file, and SQLite snapshots: real files in a
// temporary folder, with the clock handed in.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { listLocal } from "../src/backups/destination.js";
import { mirrorFiles } from "../src/backups/files.js";
import { dumpSqlite, verifySqlite } from "../src/backups/sources.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "identity-files-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DAY = 24 * 60 * 60_000;
const start = new Date("2026-12-20T10:00:00.000Z");
const later = (ms: number) => new Date(start.getTime() + ms);

describe("folders of files", () => {
  let source: string;
  let backups: string;
  let target: string;
  const write = (name: string, body: string, at = later(-DAY)) => {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    fs.utimesSync(file, at, at);
  };
  const held = () => fs.readdirSync(target).filter((n) => !n.startsWith(".")).sort();
  const body = (name: string) => fs.readFileSync(path.join(target, name), "utf8");
  const pass = (at = start) => mirrorFiles([path.join(source, "statements"), path.join(source, "audio")].join(","), target, at);

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(tmp, "case-"));
    source = path.join(root, "source");
    backups = path.join(root, "backups");
    target = path.join(backups, "spendlog-files", "files");
    write("statements/a.enc", "statement a");
    write("statements/b.enc", "statement b");
    write("audio/12/001.mp3", "chapter one");
  });

  it("copies each file once, under a name that gives its path back", async () => {
    assert.deepEqual(await pass(), { files: 3, bytes: 33, copied: 3, expired: [] });
    assert.deepEqual(held().map(decodeURIComponent), ["audio/12/001.mp3", "statements/a.enc", "statements/b.enc"]);
    assert.equal(body("audio%2F12%2F001.mp3"), "chapter one");
    write("statements/c.enc", "statement c");
    assert.equal((await pass(later(60_000))).copied, 1);
    assert.equal((await pass(later(120_000))).copied, 0);
    // What "copy the existing ones to Drive" goes by: no notes, nothing half-written.
    fs.writeFileSync(path.join(target, "x.part"), "half");
    assert.equal((await listLocal(backups)).length, 4);
    await pass(later(180_000));
    assert.ok(!held().includes("x.part"));
  });

  it("keeps a deleted file 90 days, and forgets the countdown if it comes back", async () => {
    await pass();
    fs.rmSync(path.join(source, "statements/a.enc"));
    await pass(later(DAY));
    assert.equal((await pass(later(90 * DAY))).files, 3);
    write("statements/a.enc", "statement a");
    await pass(later(90.5 * DAY));
    fs.rmSync(path.join(source, "statements/a.enc"));
    assert.equal((await pass(later(92 * DAY))).files, 3, "counted again from now");
    assert.deepEqual((await pass(later(183 * DAY))).expired, ["statements%2Fa.enc"]);
    assert.ok(!held().includes("statements%2Fa.enc"));
  });

  it("keeps the earlier version of a file that changed", async () => {
    await pass();
    write("statements/a.enc", "damaged!", start);
    assert.equal((await pass(later(DAY))).files, 4);
    assert.equal(body("statements%2Fa.enc"), "damaged!");
    assert.equal(body("statements%2Fa.enc~2026-12-21T10-00"), "statement a");
    assert.deepEqual((await pass(later(92 * DAY))).expired, ["statements%2Fa.enc~2026-12-21T10-00"]);
  });

  it("leaves a file still being written for the next time", async () => {
    write("audio/12/002.mp3", "half", later(-30_000));
    assert.equal((await pass()).copied, 3);
    assert.equal((await pass(later(5 * 60_000))).copied, 1);
  });

  it("fails, deleting nothing, when a folder is missing or suddenly empty", async () => {
    await pass();
    fs.rmSync(path.join(source, "statements/a.enc"));
    fs.rmSync(path.join(source, "statements/b.enc"));
    await assert.rejects(pass(later(200 * DAY)), /statements is empty, though its files were backed up before/);
    fs.rmSync(path.join(source, "statements"), { recursive: true });
    await assert.rejects(pass(later(200 * DAY)), /ENOENT/);
    assert.equal(held().length, 3);
  });
});

describe("a SQLite database", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "sqlite-"));
  const file = path.join(dir, "bookly.db");

  it("is whole while the app has it open, and after it has closed it", async () => {
    const app = new DatabaseSync(file);
    app.exec("PRAGMA journal_mode = WAL; CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT); CREATE TABLE \"odd \"\"name\" (a);");
    app.exec("INSERT INTO books (title) VALUES ('Dune'), ('Emma');");
    assert.ok(fs.existsSync(`${file}-wal`), "the rows are still only in the -wal");
    for (const name of ["open", "closed"]) {
      if (name === "closed") app.close();
      const out = path.join(dir, `${name}.sqlite.gz`);
      const result = await dumpSqlite(file, out);
      assert.equal(result.items, 2, name);
      assert.equal(result.bytes, fs.statSync(out).size);
      const restored = path.join(dir, `${name}-restored.db`);
      fs.writeFileSync(restored, zlib.gunzipSync(fs.readFileSync(out)));
      const db = new DatabaseSync(restored);
      assert.deepEqual((db.prepare("SELECT title FROM books ORDER BY id").all() as { title: string }[]).map((r) => r.title), ["Dune", "Emma"]);
      db.close();
    }
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes(".part")), []);
  });

  it("says so when the file is missing or damaged", async () => {
    await assert.rejects(dumpSqlite(path.join(dir, "nope.db"), path.join(dir, "x.sqlite.gz")));
    assert.ok(!fs.existsSync(path.join(dir, "nope.db")), "looking must not make one");
    const broken = path.join(dir, "broken.db");
    fs.writeFileSync(broken, "this is not a database, but it is long enough to look at".repeat(40));
    assert.throws(() => verifySqlite(broken), /not a database/);
  });
});
