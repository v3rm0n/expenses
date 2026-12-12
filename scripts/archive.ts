import { createDecipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import { BACKUP_LOCK_ID, BACKUP_MAGIC } from "../src/server/backup";
import {
  verifyReferencedDocuments,
  syncPath,
  documentDirectory,
  snapshotDocuments,
  verifyDocument,
} from "../src/server/backup-documents";
import { postgresTools } from "../src/server/backup-postgres";

export { writeBackup } from "../src/server/backup";

const exec = promisify(execFile);

async function extractArchive(input: string, key: string, temporary: string) {
  const archive = path.join(temporary, "archive.tar.gz");
  const handle = await open(input, "r");
  try {
    const { size } = await handle.stat();
    const prefix = Buffer.alloc(BACKUP_MAGIC.length + 12);
    const tag = Buffer.alloc(16);
    if (size <= prefix.length + tag.length)
      throw new Error("Not an Expenses backup.");
    await handle.read(prefix, 0, prefix.length, 0);
    if (!prefix.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC))
      throw new Error("Not an Expenses backup.");
    await handle.read(tag, 0, tag.length, size - tag.length);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(key, "hex"),
      prefix.subarray(BACKUP_MAGIC.length),
    );
    decipher.setAuthTag(tag);
    await pipeline(
      handle.createReadStream({
        start: prefix.length,
        end: size - tag.length - 1,
        autoClose: false,
      }),
      decipher,
      createWriteStream(archive, { mode: 0o600 }),
    );
  } finally {
    await handle.close();
  }

  const listing = (
    await exec("tar", ["-tzf", archive], { maxBuffer: 64 * 1024 * 1024 })
  ).stdout
    .trimEnd()
    .split("\n");
  const types = (
    await exec("tar", ["-tvzf", archive], { maxBuffer: 64 * 1024 * 1024 })
  ).stdout
    .trimEnd()
    .split("\n");
  const files = new Set(listing.map((name) => name.replace(/\/$/, "")));
  if (
    files.size !== listing.length ||
    listing.length !== types.length ||
    !files.has("manifest.json") ||
    !files.has("database.dump") ||
    listing.some((name, index) => {
      if (
        /^(?:manifest\.json|database\.dump|documents\/(?:receipts|emails)\/[a-f0-9]{64}\.[a-z]+)$/.test(
          name,
        )
      )
        return types[index][0] !== "-";
      return (
        !/^documents(?:\/(?:receipts|emails))?\/?$/.test(name) ||
        types[index][0] !== "d"
      );
    })
  )
    throw new Error("Backup contains missing or unexpected archive entries.");

  await exec("tar", [
    "-xzf",
    archive,
    "-C",
    temporary,
    "--no-same-owner",
    "--no-same-permissions",
  ]);
  if (
    JSON.parse(await readFile(path.join(temporary, "manifest.json"), "utf8"))
      .version !== 1
  )
    throw new Error("Unsupported backup version.");
}

async function publishDocuments(
  staged: string,
  dataDir: string,
  references: Map<string, string>,
) {
  const folders = ["receipts", "emails"];
  for (const folder of folders)
    await documentDirectory(path.join(dataDir, folder), true);

  const added: string[] = [];
  try {
    for (const [relative, expected] of references) {
      const file = path.join(staged, relative);
      const destination = path.join(dataDir, relative);
      await syncPath(file);
      try {
        await link(file, destination);
        added.push(destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await verifyDocument(destination, relative, expected);
        await syncPath(destination);
      }
    }
    for (const folder of folders) await syncPath(path.join(dataDir, folder));
    await syncPath(dataDir);
  } catch (error) {
    await Promise.all(added.map((file) => rm(file, { force: true })));
    throw error;
  }
}

export async function restoreBackup(
  databaseUrl: string,
  dataDir: string,
  key: string,
  input: string,
) {
  const temporary = await mkdtemp(path.join(tmpdir(), "expenses-restore-"));
  try {
    await extractArchive(input, key, temporary);
    const tools = postgresTools(databaseUrl, ["pg_restore", "psql"]);
    const dump = path.join(temporary, "database.dump");
    const references = await snapshotDocuments(
      (args, files) => tools.run("pg_restore", args, files),
      dump,
      path.join(temporary, "document-references.sql"),
    );
    const documents = path.join(temporary, "documents");
    await verifyReferencedDocuments(documents, references);
    const rendered = path.join(temporary, "database.sql");
    await tools.run(
      "pg_restore",
      ["--schema=public", "--no-owner", "--no-privileges", "--file=-"],
      { input: dump, output: rendered },
    );

    await tools.withTarget(async (client) => {
      const {
        rows: [lock],
      } = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock($1) AS acquired",
        [BACKUP_LOCK_ID],
      );
      if (!lock.acquired)
        throw new Error("A backup or restore is already in progress.");

      // The lock exists only in DATABASE_URL's database on its server, even
      // when the PostgreSQL tools run in the local Compose service.
      const challenge = randomBytes(8).readBigInt64BE().toString();
      await client.query("SELECT pg_advisory_lock($1::bigint)", [challenge]);
      const verifyTarget = `DO $verify$ BEGIN
        IF pg_try_advisory_lock('${challenge}'::bigint) THEN
          RAISE EXCEPTION 'Restore client did not reach the configured target database';
        END IF;
      END $verify$;\n`;
      const psql = [
        ...tools.connection,
        "--no-password",
        "--no-psqlrc",
        "--set=ON_ERROR_STOP=1",
        "--single-transaction",
      ];
      await tools.run("psql", [...psql, "--command", verifyTarget]);

      // Stage on the destination volume. Content-addressed paths are added
      // without replacing anything the original database may still reference.
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const target = await realpath(dataDir);
      const staged = await mkdtemp(path.join(target, ".expenses-restore-"));
      try {
        await verifyReferencedDocuments(documents, references, staged);
        const replacement = path.join(temporary, "replace.sql");
        await pipeline(
          (async function* () {
            yield verifyTarget +
              `
              DROP SCHEMA IF EXISTS pgboss CASCADE;
              DROP SCHEMA IF EXISTS public CASCADE;
              CREATE SCHEMA public;
            `;
            yield* createReadStream(rendered);
            yield `
              DELETE FROM public.web_sessions;
              DELETE FROM public.bank_states;
              DELETE FROM public.auth_attempts;
              DELETE FROM public.settings WHERE key = 'worker_heartbeat';
            ` + verifyTarget;
          })(),
          createWriteStream(replacement, { mode: 0o600 }),
        );
        await publishDocuments(staged, target, references);
        // Keep verified files on database errors too. A lost connection can
        // hide a successful COMMIT, and either database state needs its files.
        await tools.run("psql", [...psql, "--file=-"], { input: replacement });
      } finally {
        await rm(staged, { recursive: true, force: true });
      }
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
