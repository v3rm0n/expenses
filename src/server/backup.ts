import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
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
  isBackupDue,
  selectBackupsToPrune,
  type BackupFrequency,
  type BackupScheduleStatus,
} from "../lib/alerts";
import { config } from "./config";
import { pool, query, type DB } from "./db";
import { postgresTools } from "./backup-postgres";
import {
  verifyReferencedDocuments,
  syncPath,
  snapshotDocuments,
} from "./backup-documents";
import { AppError } from "./errors";

const exec = promisify(execFile);
export const BACKUP_MAGIC = Buffer.from("EXPENSES1");
const BACKUP_SCHEDULE_KEY = "backup:schedule";
export const BACKUP_LOCK_ID = 4317007;

export async function writeBackup(
  databaseUrl: string,
  dataDir: string,
  key: string,
  output: string,
) {
  const temporary = await mkdtemp(path.join(tmpdir(), "expenses-backup-"));
  const partial = `${output}.${randomUUID()}.partial`;
  try {
    const tools = postgresTools(databaseUrl, ["pg_dump", "pg_restore"]);
    const dump = path.join(temporary, "database.dump");
    await tools.withTarget(async (client) => {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const {
        rows: [{ snapshot }],
      } = await client.query<{ snapshot: string }>(
        "SELECT pg_export_snapshot() AS snapshot",
      );
      await tools.run(
        "pg_dump",
        [
          ...tools.connection,
          "--no-password",
          "--format=custom",
          "--no-owner",
          "--no-privileges",
          "--exclude-schema=pgboss",
          "--snapshot",
          snapshot,
        ],
        { output: dump },
      );
      await client.query("COMMIT");
    });
    const references = await snapshotDocuments(
      (args, files) => tools.run("pg_restore", args, files),
      dump,
      path.join(temporary, "document-references.sql"),
    );
    await verifyReferencedDocuments(
      dataDir,
      references,
      path.join(temporary, "documents"),
    );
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
    const outputDir = path.dirname(
      path.resolve(/* turbopackIgnore: true */ output),
    );
    await mkdir(outputDir, { recursive: true, mode: 0o700 });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
    await writeFile(partial, Buffer.concat([BACKUP_MAGIC, iv]), {
      mode: 0o600,
      flag: "wx",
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
    await syncPath(outputDir);
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await rm(partial, { force: true });
  }
}

function defaultBackupSchedule(): BackupScheduleStatus {
  return {
    frequency: "off",
    enabledAt: null,
    retentionCount: DEFAULT_BACKUP_RETENTION,
    lastBackupAt: null,
    lastBackupFile: null,
    lastBackupSize: null,
    lastStatus: null,
    lastError: null,
    lastAutomaticFailureAt: null,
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
    enabledAt: typeof obj.enabledAt === "string" ? obj.enabledAt : null,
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
    lastAutomaticFailureAt:
      typeof obj.lastAutomaticFailureAt === "string"
        ? obj.lastAutomaticFailureAt
        : null,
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

async function updateBackupSchedule(
  changes: Partial<BackupScheduleStatus>,
  db: DB = pool,
): Promise<BackupScheduleStatus> {
  const [row] = await query<{ value: unknown }>(
    `INSERT INTO settings(key,value) VALUES($1,$2)
     ON CONFLICT(key) DO UPDATE SET
       value=(CASE WHEN jsonb_typeof(settings.value)='object' THEN settings.value ELSE '{}'::jsonb END) || excluded.value,
       updated_at=now()
     RETURNING value`,
    [BACKUP_SCHEDULE_KEY, JSON.stringify(changes)],
    db,
  );
  return normalizeBackupSchedule(row.value);
}

export async function saveBackupSchedule(input: {
  frequency: BackupFrequency;
  retentionCount: number;
}): Promise<BackupScheduleStatus> {
  const settings = {
    frequency: input.frequency,
    retentionCount: Math.min(90, Math.max(1, Math.round(input.retentionCount))),
    enabledAt: input.frequency === "off" ? null : new Date().toISOString(),
  };
  const [row] = await query<{ value: unknown }>(
    `INSERT INTO settings(key,value) VALUES($1,$2)
     ON CONFLICT(key) DO UPDATE SET value=(CASE WHEN jsonb_typeof(settings.value)='object' THEN settings.value ELSE '{}'::jsonb END) || excluded.value ||
       CASE WHEN settings.value->>'frequency' IN ('daily','weekly')
              AND excluded.value->>'frequency' <> 'off'
            THEN jsonb_build_object('enabledAt', settings.value->>'enabledAt')
            ELSE '{}'::jsonb END,
       updated_at=now()
     RETURNING value`,
    [BACKUP_SCHEDULE_KEY, JSON.stringify(settings)],
  );
  return normalizeBackupSchedule(row.value);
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
  manual?: boolean;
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
    if (!acquired && options?.manual)
      throw new AppError("A backup or restore is already in progress.", 409);

    const schedule = await getBackupSchedule(db);
    if (!acquired || (!options?.manual && !isBackupDue(schedule)))
      return schedule;

    const dir = path.resolve(
      /* turbopackIgnore: true */ options?.backupDir || config.backupDir,
    );
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = options?.manual
      ? `expenses-manual-${timestamp}-${randomUUID()}.enc`
      : `expenses-scheduled-${timestamp}-${randomUUID()}.enc`;
    const output = path.join(dir, filename);

    let size: number;
    try {
      await writeBackup(
        config.databaseUrl,
        config.dataDir,
        config.encryptionKey,
        output,
      );
      size = (await stat(output)).size;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Encrypted backup failed.";
      const failed = await updateBackupSchedule(
        {
          lastStatus: "error",
          lastError: message,
          ...(options?.manual
            ? {}
            : { lastAutomaticFailureAt: new Date().toISOString() }),
        },
        db,
      );
      if (options?.manual) throw new AppError(message, 500);
      return failed;
    }

    const updated = await updateBackupSchedule(
      {
        lastBackupAt: new Date().toISOString(),
        lastBackupFile: filename,
        lastBackupSize: size,
        lastStatus: "ok",
        lastError: null,
        lastAutomaticFailureAt: null,
      },
      db,
    );
    if (!options?.manual) {
      try {
        await pruneBackupDirectory(dir, updated.retentionCount);
      } catch {
        return updateBackupSchedule(
          {
            lastStatus: "error",
            lastError:
              "Encrypted backup saved, but scheduled retention could not finish.",
          },
          db,
        );
      }
    }
    return updated;
  } finally {
    if (acquired) {
      await query("SELECT pg_advisory_unlock($1)", [BACKUP_LOCK_ID], db).catch(
        () => undefined,
      );
    }
    db.release();
  }
}
