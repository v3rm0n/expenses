import { createCipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import {
  DEFAULT_BACKUP_RETENTION,
  selectBackupsToPrune,
  type BackupFrequency,
  type BackupScheduleStatus,
} from "../lib/alerts";
import { config } from "./config";
import { pool, query, type DB } from "./db";
import { docker } from "./docker";
import { AppError } from "./errors";

const exec = promisify(execFile);
const BACKUP_MAGIC = Buffer.from("EXPENSES1");
const BACKUP_SCHEDULE_KEY = "backup:schedule";
const BACKUP_LOCK_ID = 4317005;

function dbArgs(url: string) {
  const parsed = new URL(url);
  return [
    "--username",
    decodeURIComponent(parsed.username),
    "--dbname",
    decodeURIComponent(parsed.pathname.slice(1)),
  ];
}

async function dumpDatabase(databaseUrl: string, dumpPath: string) {
  const parsed = new URL(databaseUrl);
  const directArgs = [
    ...(parsed.hostname ? ["--host", parsed.hostname] : []),
    ...(parsed.port ? ["--port", parsed.port] : []),
    ...dbArgs(databaseUrl),
    "--format=custom",
    "--no-owner",
    "--no-privileges",
    "--exclude-schema=pgboss",
    "--file",
    dumpPath,
  ];
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
  try {
    await exec("pg_dump", directArgs, { env });
    await chmod(dumpPath, 0o600);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  const dump = await docker([
    "compose",
    "--env-file",
    ".env.local",
    "exec",
    "-T",
    "db",
    "pg_dump",
    ...dbArgs(databaseUrl),
    "--format=custom",
    "--no-owner",
    "--no-privileges",
    "--exclude-schema=pgboss",
  ]);
  await writeFile(dumpPath, dump, { mode: 0o600 });
}

export async function copyDocuments(source: string, target: string) {
  for (const folder of ["receipts", "emails"]) {
    await mkdir(path.join(/* turbopackIgnore: true */ target, folder), {
      recursive: true,
      mode: 0o700,
    });
    const files = await readdir(
      path.join(/* turbopackIgnore: true */ source, folder),
      {
        withFileTypes: true,
      },
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files) {
      if (file.isFile()) {
        const destination = path.join(
          /* turbopackIgnore: true */ target,
          folder,
          file.name,
        );
        await copyFile(
          path.join(/* turbopackIgnore: true */ source, folder, file.name),
          destination,
        );
        await chmod(destination, 0o600);
      }
    }
  }
}

export async function writeBackup(
  databaseUrl: string,
  dataDir: string,
  key: string,
  output: string,
) {
  const temporary = await mkdtemp(path.join(tmpdir(), "expenses-backup-"));
  const partial = `${output}.partial`;
  try {
    // Originals are immutable and never deleted. Dump first, then copy files:
    // any file referenced by this DB snapshot already exists in the store.
    await dumpDatabase(databaseUrl, path.join(temporary, "database.dump"));
    await copyDocuments(dataDir, path.join(temporary, "documents"));
    await writeFile(
      path.join(temporary, "manifest.json"),
      JSON.stringify({ version: 1, createdAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    await exec("tar", [
      "-czf",
      path.join(temporary, "archive.tar.gz"),
      "-C",
      temporary,
      "manifest.json",
      "database.dump",
      "documents",
    ]);
    await mkdir(
      path.dirname(path.resolve(/* turbopackIgnore: true */ output)),
      {
        recursive: true,
        mode: 0o700,
      },
    );
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
    await writeFile(partial, Buffer.concat([BACKUP_MAGIC, iv]), {
      mode: 0o600,
    });
    await pipeline(
      createReadStream(path.join(temporary, "archive.tar.gz")),
      cipher,
      createWriteStream(partial, { flags: "a", mode: 0o600 }),
    );
    const handle = await open(partial, "a");
    try {
      await handle.write(cipher.getAuthTag());
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(partial, output);
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await rm(partial, { force: true });
  }
}

function defaultBackupSchedule(): BackupScheduleStatus {
  return {
    frequency: "off",
    retentionCount: DEFAULT_BACKUP_RETENTION,
    lastBackupAt: null,
    lastBackupFile: null,
    lastBackupSize: null,
    lastStatus: null,
    lastError: null,
  };
}

function normalizeBackupSchedule(raw: unknown): BackupScheduleStatus {
  const base = defaultBackupSchedule();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Partial<BackupScheduleStatus>;
  return {
    frequency:
      obj.frequency === "daily" || obj.frequency === "weekly"
        ? obj.frequency
        : "off",
    retentionCount:
      typeof obj.retentionCount === "number" &&
      Number.isInteger(obj.retentionCount)
        ? Math.min(90, Math.max(1, obj.retentionCount))
        : DEFAULT_BACKUP_RETENTION,
    lastBackupAt:
      typeof obj.lastBackupAt === "string" ? obj.lastBackupAt : null,
    lastBackupFile:
      typeof obj.lastBackupFile === "string" ? obj.lastBackupFile : null,
    lastBackupSize:
      typeof obj.lastBackupSize === "number" &&
      Number.isFinite(obj.lastBackupSize)
        ? obj.lastBackupSize
        : null,
    lastStatus:
      obj.lastStatus === "ok" || obj.lastStatus === "error"
        ? obj.lastStatus
        : null,
    lastError: typeof obj.lastError === "string" ? obj.lastError : null,
  };
}

export async function getBackupSchedule(
  db: DB = pool,
): Promise<BackupScheduleStatus> {
  const [row] = await query<{ value: unknown }>(
    "SELECT value FROM settings WHERE key=$1",
    [BACKUP_SCHEDULE_KEY],
    db,
  );
  return normalizeBackupSchedule(row?.value);
}

async function persistBackupSchedule(
  schedule: BackupScheduleStatus,
  db: DB = pool,
) {
  await query(
    "INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
    [BACKUP_SCHEDULE_KEY, JSON.stringify(schedule)],
    db,
  );
}

export async function saveBackupSchedule(input: {
  frequency: BackupFrequency;
  retentionCount: number;
}): Promise<BackupScheduleStatus> {
  const existing = await getBackupSchedule();
  const next: BackupScheduleStatus = {
    ...existing,
    frequency: input.frequency,
    retentionCount: Math.min(90, Math.max(1, Math.round(input.retentionCount))),
  };
  await persistBackupSchedule(next);
  return next;
}

export async function pruneBackupDirectory(
  backupDir: string,
  retentionCount: number,
): Promise<string[]> {
  const entries = await readdir(backupDir, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const filenames = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const toRemove = selectBackupsToPrune(filenames, retentionCount);
  for (const name of toRemove) {
    await rm(path.join(backupDir, name), { force: true });
  }
  return toRemove;
}

export async function runScheduledBackup(options?: {
  backupDir?: string;
  throwOnBusy?: boolean;
  throwOnError?: boolean;
}): Promise<BackupScheduleStatus> {
  const db = await pool.connect();
  let acquired = false;
  try {
    const [lock] = await query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS acquired",
      [BACKUP_LOCK_ID],
      db,
    );
    acquired = Boolean(lock?.acquired);
    if (!acquired) {
      if (options?.throwOnBusy) {
        throw new AppError("A backup is already in progress.", 409);
      }
      return await getBackupSchedule(db);
    }

    const schedule = await getBackupSchedule(db);
    const dir = path.resolve(
      /* turbopackIgnore: true */ options?.backupDir || config.backupDir,
    );
    const filename = `expenses-${new Date().toISOString().replace(/[:.]/g, "-")}.enc`;
    const output = path.join(dir, filename);

    try {
      await writeBackup(
        config.databaseUrl,
        config.dataDir,
        config.encryptionKey,
        output,
      );
      const info = await stat(output);
      await pruneBackupDirectory(dir, schedule.retentionCount);
      const updated: BackupScheduleStatus = {
        ...schedule,
        lastBackupAt: new Date().toISOString(),
        lastBackupFile: filename,
        lastBackupSize: info.size,
        lastStatus: "ok",
        lastError: null,
      };
      await persistBackupSchedule(updated, db);
      return updated;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Encrypted backup failed.";
      const failed: BackupScheduleStatus = {
        ...schedule,
        lastStatus: "error",
        lastError: message,
      };
      await persistBackupSchedule(failed, db);
      if (options?.throwOnError) {
        throw new AppError(message, 500);
      }
      return failed;
    }
  } finally {
    if (acquired) {
      await query("SELECT pg_advisory_unlock($1)", [BACKUP_LOCK_ID], db).catch(
        () => undefined,
      );
    }
    db.release();
  }
}
