import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import pg from "pg";
import { isolatedDatabase } from "./test-database";

const exec = promisify(execFile);
const baseUrl = process.env.BACKUP_TEST_DATABASE_URL;
if (!baseUrl)
  throw new Error(
    "Set BACKUP_TEST_DATABASE_URL to an isolated synthetic PostgreSQL server.",
  );
process.env.DATABASE_URL = baseUrl;
const source = await isolatedDatabase("backup_source");
const target = await isolatedDatabase("backup_target");
const temporary = await mkdtemp(path.join(tmpdir(), "expenses-backup-test-"));
const originals = path.join(temporary, "originals");
const destination = path.join(temporary, "destination");
const backups = path.join(temporary, "backups");
const archive = path.join(backups, "roundtrip.enc");
const key = randomBytes(32).toString("hex");
Object.assign(process.env, {
  DATABASE_URL: source.url,
  ENCRYPTION_KEY: key,
  DATA_DIR: originals,
  BACKUP_DIR: backups,
  OWNER_SETUP_TOKEN: randomBytes(32).toString("hex"),
  INBOUND_EMAIL_TOKEN: randomBytes(32).toString("hex"),
  EXPENSES_MCP_TOKEN: "",
  EXPENSES_MCP_WRITE_TOKEN: "",
});

const { migrate, pool } = await import("../src/server/db");
const { restoreBackup, writeBackup } = await import("./archive");
const { BACKUP_MAGIC, runScheduledBackup, saveBackupSchedule } =
  await import("../src/server/backup");
const { isBackupDue } = await import("../src/lib/alerts");
const destinationDb = new pg.Client({ connectionString: target.url });
const original = (folder: string, extension: string, content: string) => {
  const hash = createHash("sha256").update(content).digest("hex");
  return { hash, location: `${folder}/${hash}.${extension}`, content };
};
const receipt = original("receipts", "txt", "synthetic receipt");
const email = original("emails", "eml", "Subject: synthetic\r\n\r\nE-mail");
const oldReceipt = original("receipts", "txt", "original target receipt");
const scheduled = async () =>
  (await readdir(backups)).filter((name) =>
    name.startsWith("expenses-scheduled-"),
  );

async function legacyArchive(missingEmail: boolean) {
  const encrypted = await readFile(archive);
  const nonce = encrypted.subarray(
    BACKUP_MAGIC.length,
    BACKUP_MAGIC.length + 12,
  );
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(key, "hex"),
    nonce,
  );
  decipher.setAuthTag(encrypted.subarray(-16));
  const folder = await mkdtemp(path.join(temporary, "legacy-"));
  const tar = path.join(folder, "archive.tar.gz");
  await writeFile(
    tar,
    Buffer.concat([
      decipher.update(encrypted.subarray(BACKUP_MAGIC.length + 12, -16)),
      decipher.final(),
    ]),
  );
  await exec("tar", ["-xzf", tar, "-C", folder]);
  const previouslyUnreferenced = original(
    "receipts",
    "txt",
    "historical unreferenced file",
  );
  await writeFile(
    path.join(folder, "documents", previouslyUnreferenced.location),
    previouslyUnreferenced.content,
  );
  if (missingEmail) await rm(path.join(folder, "documents", email.location));
  await exec("tar", [
    "-czf",
    tar,
    "-C",
    folder,
    "manifest.json",
    "database.dump",
    "documents",
  ]);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
  const encryptedTar = Buffer.concat([
    cipher.update(await readFile(tar)),
    cipher.final(),
  ]);
  const output = path.join(
    backups,
    missingEmail ? "legacy-incomplete.enc" : "legacy-complete.enc",
  );
  await writeFile(
    output,
    Buffer.concat([BACKUP_MAGIC, iv, encryptedTar, cipher.getAuthTag()]),
  );
  return output;
}

async function seedTarget() {
  await destinationDb.query(
    await readFile("migrations/001-initial.sql", "utf8"),
  );
  await destinationDb.query(
    "INSERT INTO owner(id,name,password_hash) VALUES(1,'Original target','test')",
  );
  await destinationDb.query(
    "INSERT INTO auth_attempts(key,expires_at) VALUES('original-target',now())",
  );
  await destinationDb.query(
    "CREATE SCHEMA pgboss; CREATE TABLE pgboss.original(id int);",
  );
  await destinationDb.query(
    "INSERT INTO receipts(file_hash,filename,content_type,storage_path) VALUES($1,'original.txt','text/plain',$2)",
    [oldReceipt.hash, oldReceipt.location],
  );
  await mkdir(path.join(destination, "receipts"), { recursive: true });
  await writeFile(
    path.join(destination, oldReceipt.location),
    oldReceipt.content,
  );
}

async function assertOriginalTarget() {
  assert.equal(
    (await destinationDb.query("SELECT name FROM owner")).rows[0].name,
    "Original target",
  );
  assert.equal(
    (await destinationDb.query("SELECT key FROM auth_attempts")).rows[0].key,
    "original-target",
  );
  assert.equal(
    (
      await destinationDb.query(
        "SELECT to_regclass('pgboss.original') AS queue",
      )
    ).rows[0].queue,
    "pgboss.original",
  );
  assert.equal(
    await readFile(path.join(destination, oldReceipt.location), "utf8"),
    oldReceipt.content,
  );
}

try {
  await migrate();
  await destinationDb.connect();
  await writeBackup(
    source.url,
    originals,
    key,
    path.join(backups, "empty.enc"),
  );
  await seedTarget();
  await pool.query(
    "INSERT INTO owner(id,name,password_hash) VALUES(1,'Restored source','test')",
  );
  await pool.query(
    "INSERT INTO auth_attempts(key,expires_at) VALUES('from-snapshot',now())",
  );
  await pool.query(
    "INSERT INTO settings(key,value) VALUES('worker_heartbeat','true')",
  );
  await pool.query(
    "INSERT INTO receipts(file_hash,filename,content_type,storage_path) VALUES($1,'receipt.txt','text/plain',$2)",
    [receipt.hash, receipt.location],
  );
  await pool.query(
    "INSERT INTO inbound_emails(source_key,storage_path) VALUES($1,$2)",
    [email.hash, email.location],
  );

  await writeFile(archive, "previous complete archive");
  await assert.rejects(
    writeBackup(source.url, originals, key, archive),
    /missing.*document/i,
  );
  await mkdir(path.join(originals, "emails"), { recursive: true });
  await writeFile(path.join(originals, email.location), email.content);
  await mkdir(path.join(originals, "receipts"), { recursive: true });
  await assert.rejects(
    writeBackup(source.url, originals, key, archive),
    /missing.*receipts\//i,
  );
  await writeFile(path.join(originals, receipt.location), "corrupted");
  await assert.rejects(
    writeBackup(source.url, originals, key, archive),
    /hash mismatch/i,
  );
  assert.equal(await readFile(archive, "utf8"), "previous complete archive");
  await writeFile(path.join(originals, receipt.location), receipt.content);
  await rm(path.join(originals, email.location));
  await assert.rejects(
    writeBackup(source.url, originals, key, archive),
    /missing.*emails\//i,
  );
  await writeFile(path.join(originals, email.location), email.content);
  await writeBackup(source.url, originals, key, archive);

  const wrongServerUrl = process.env.BACKUP_TEST_COMPOSE_OTHER_URL;
  if (wrongServerUrl) {
    const otherAdmin = new pg.Client({ connectionString: wrongServerUrl });
    const misleading = new URL(wrongServerUrl);
    misleading.pathname = `/${target.name}`;
    await otherAdmin.connect();
    try {
      // The Compose service has the same database name and role as the
      // configured target, but they are on different PostgreSQL servers.
      await otherAdmin.query(`CREATE DATABASE "${target.name}"`);
      await assert.rejects(
        restoreBackup(misleading.href, destination, key, archive),
        /did not reach the configured target database/,
      );
      await assertOriginalTarget();
    } finally {
      await otherAdmin.query(
        `DROP DATABASE IF EXISTS "${target.name}" WITH (FORCE)`,
      );
      await otherAdmin.end();
    }
  }

  const legacy = await legacyArchive(true);
  await assert.rejects(
    restoreBackup(target.url, destination, key, legacy),
    /missing.*emails\//i,
  );
  await assertOriginalTarget();

  await writeFile(
    path.join(destination, receipt.location),
    "conflicting destination document",
  );
  await assert.rejects(
    restoreBackup(target.url, destination, key, archive),
    /hash mismatch/i,
  );
  await assertOriginalTarget();
  assert.equal(
    await readFile(path.join(destination, receipt.location), "utf8"),
    "conflicting destination document",
  );
  await rm(path.join(destination, receipt.location));

  await destinationDb.query(`
    CREATE FUNCTION pg_catalog.test_block_restore() RETURNS event_trigger
    LANGUAGE plpgsql AS $$ BEGIN
      IF current_query() LIKE '%DROP SCHEMA IF EXISTS public%' THEN
        RAISE EXCEPTION 'synthetic database restore failure';
      END IF;
    END $$;
    CREATE EVENT TRIGGER test_block_restore ON ddl_command_start
    WHEN TAG IN ('DROP SCHEMA') EXECUTE FUNCTION pg_catalog.test_block_restore();
  `);
  await assert.rejects(
    restoreBackup(target.url, destination, key, archive),
    /synthetic database restore failure/,
  );
  await assertOriginalTarget();
  await destinationDb.query(
    "DROP EVENT TRIGGER test_block_restore; DROP FUNCTION pg_catalog.test_block_restore()",
  );
  await restoreBackup(target.url, destination, key, await legacyArchive(false));
  assert.equal(
    (await destinationDb.query("SELECT name FROM owner")).rows[0].name,
    "Restored source",
  );
  assert.equal(
    (await destinationDb.query("SELECT count(*)::int AS n FROM auth_attempts"))
      .rows[0].n,
    0,
  );
  assert.equal(
    (await destinationDb.query("SELECT to_regnamespace('pgboss') AS queue"))
      .rows[0].queue,
    null,
  );
  assert.equal(
    (
      await destinationDb.query(
        "SELECT count(*)::int AS n FROM settings WHERE key='worker_heartbeat'",
      )
    ).rows[0].n,
    0,
  );
  assert.equal(
    (await pool.query("SELECT count(*)::int AS n FROM auth_attempts")).rows[0]
      .n,
    1,
  );
  for (const file of [receipt, email, oldReceipt])
    assert.equal(
      await readFile(path.join(destination, file.location), "utf8"),
      file.content,
    );
  console.log(
    "✓ snapshot validation, legacy rejection, failed restore and round trip",
  );

  const cliOutput = (
    await exec(process.execPath, ["--import", "tsx", "scripts/backup.ts"])
  ).stdout;
  const cliArchive = cliOutput.trim().split("saved: ").at(-1)!;
  assert.match(path.basename(cliArchive), /^expenses-\d{4}-.*\.enc$/);
  await saveBackupSchedule({ frequency: "daily", retentionCount: 1 });
  const first = await runScheduledBackup();
  assert.equal(first.lastStatus, "ok", first.lastError ?? undefined);
  assert.equal((await scheduled()).length, 1);
  await readFile(cliArchive);
  await pool.query(
    "UPDATE settings SET value=value-'lastBackupAt' WHERE key='backup:schedule'",
  );

  const concurrent = original("receipts", "txt", "concurrent upload");
  const blocker = await pool.connect();
  let running: ReturnType<typeof runScheduledBackup> | undefined;
  try {
    await blocker.query("BEGIN; LOCK TABLE receipts IN ACCESS EXCLUSIVE MODE");
    running = runScheduledBackup();
    let dumping = false;
    for (let attempt = 0; attempt < 100 && !dumping; attempt++) {
      const result = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name='pg_dump' AND wait_event_type='Lock'",
      );
      dumping = Boolean(result.rowCount);
      if (!dumping) await setTimeout(100);
    }
    assert(dumping, "automatic backup did not start its dump");
    await saveBackupSchedule({ frequency: "off", retentionCount: 2 });
    await blocker.query(
      "INSERT INTO receipts(file_hash,filename,content_type,storage_path) VALUES($1,'new.txt','text/plain',$2)",
      [concurrent.hash, concurrent.location],
    );
  } finally {
    await blocker.query("COMMIT");
    blocker.release();
    await running;
  }
  const edited = await running!;
  assert.equal(edited.frequency, "off");
  assert.equal(edited.retentionCount, 2);
  assert.equal(edited.lastStatus, "ok", edited.lastError ?? undefined);
  assert.equal((await scheduled()).length, 2);
  assert.equal(
    (await runScheduledBackup()).lastBackupFile,
    edited.lastBackupFile,
  );
  await readFile(cliArchive);

  await saveBackupSchedule({ frequency: "daily", retentionCount: 1 });
  await pool.query(
    "UPDATE settings SET value=jsonb_set(value,'{lastBackupAt}','\"2000-01-01T00:00:00.000Z\"') WHERE key='backup:schedule'",
  );
  const beforeFailure = await scheduled();
  const failed = await runScheduledBackup();
  assert.equal(failed.lastStatus, "error");
  assert.match(failed.lastError!, /missing.*receipts\//i);
  assert.equal(failed.lastBackupAt, "2000-01-01T00:00:00.000Z");
  assert.deepEqual(await scheduled(), beforeFailure);
  assert(!isBackupDue(failed));
  assert(isBackupDue(failed, new Date(Date.now() + 61 * 60 * 1000)));
  await readFile(cliArchive);
  await writeFile(
    path.join(originals, concurrent.location),
    concurrent.content,
  );
  const manual = await runScheduledBackup({ manual: true });
  assert.match(manual.lastBackupFile!, /^expenses-manual-/);
  assert.deepEqual(await scheduled(), beforeFailure);
  await pool.query(
    "UPDATE settings SET value=value-'lastBackupAt' WHERE key='backup:schedule'",
  );
  const pruned = await runScheduledBackup();
  assert.equal(pruned.lastStatus, "ok", pruned.lastError ?? undefined);
  assert.deepEqual(await scheduled(), [pruned.lastBackupFile]);
  await readFile(path.join(backups, manual.lastBackupFile!));
  await readFile(cliArchive);
  console.log(
    "✓ manual CLI retention, concurrent additions and settings edits, and automatic failure backoff",
  );
} finally {
  await destinationDb.end();
  await pool.end();
  await target.dispose();
  await source.dispose();
  await rm(temporary, { recursive: true, force: true });
}
