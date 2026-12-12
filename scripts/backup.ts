import path from "node:path";
import { AUTOMATED_BACKUP_PATTERN } from "../src/lib/alerts";
import { config, assertConfig } from "../src/server/config";
import { writeBackup } from "../src/server/backup";

assertConfig();
const output = path.resolve(
  process.argv[2] ||
    path.join(
      config.backupDir,
      `expenses-${new Date().toISOString().replace(/[:.]/g, "-")}.enc`,
    ),
);
if (AUTOMATED_BACKUP_PATTERN.test(path.basename(output)))
  throw new Error("That filename is reserved for scheduled backups.");
await writeBackup(
  config.databaseUrl,
  config.dataDir,
  config.encryptionKey,
  output,
);
console.log(`Encrypted database and receipt backup saved: ${output}`);
