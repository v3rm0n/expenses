import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

const tables = {
  receipts: { folder: "receipts", hashColumn: "file_hash" },
  inbound_emails: { folder: "emails", hashColumn: "source_key" },
} as const;

export const documentPattern = /^(receipts|emails)\/([a-f0-9]{64})\.[a-z]+$/;

export async function readDocumentReferences(file: string) {
  // pg_restore renders table data as PostgreSQL text COPY. Only the two
  // canonical path/hash fields are read, and neither can contain escapes.
  const references = new Map<string, string>();
  const seen = new Set<string>();
  let block:
    | { pathIndex: number; hashIndex: number; folder: string; columns: number }
    | undefined;
  const lines = createInterface({
    input: createReadStream(file),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (block) {
      if (line === "\\.") {
        block = undefined;
        continue;
      }
      const fields = line.split("\t");
      const relative = fields[block.pathIndex];
      const hash = fields[block.hashIndex];
      const match =
        fields.length === block.columns && documentPattern.exec(relative);
      if (!match || match[1] !== block.folder || match[2] !== hash)
        throw new Error(
          `Invalid ${block.folder} document path or hash in the database snapshot.`,
        );
      references.set(relative, hash);
      continue;
    }
    const header =
      /^COPY public\.(receipts|inbound_emails) \((.*)\) FROM stdin;$/.exec(
        line,
      );
    if (!header) continue;
    const table = header[1] as keyof typeof tables;
    const columns = header[2].split(", ");
    const { folder, hashColumn } = tables[table];
    const pathIndex = columns.indexOf("storage_path");
    const hashIndex = columns.indexOf(hashColumn);
    if (seen.has(table) || pathIndex < 0 || hashIndex < 0)
      throw new Error("Invalid document table in the database snapshot.");
    seen.add(table);
    block = { pathIndex, hashIndex, folder, columns: columns.length };
  }
  if (block || seen.size !== Object.keys(tables).length)
    throw new Error(
      "The database snapshot is missing receipt or email table data.",
    );
  return references;
}

export async function verifyDocument(
  file: string,
  relative: string,
  expected: string,
) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await handle.stat()).isFile())
      throw new Error(`Document is not a regular file: ${relative}`);
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false }))
      hash.update(chunk);
    if (hash.digest("hex") !== expected)
      throw new Error(`Document hash mismatch: ${relative}`);
  } finally {
    await handle.close();
  }
}

export async function documentDirectory(dir: string, create = false) {
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory())
    throw new Error(`Expected a document directory: ${dir}`);
}

export async function syncPath(file: string) {
  const handle = await open(file, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function verifyReferencedDocuments(
  source: string,
  references: Map<string, string>,
  copyTo?: string,
) {
  if (copyTo) {
    for (const folder of ["receipts", "emails"]) {
      await documentDirectory(
        path.join(/* turbopackIgnore: true */ copyTo, folder),
        true,
      );
    }
  }
  const checkedFolders = new Set<string>();
  for (const [relative, expected] of references) {
    const folder = path.dirname(relative);
    const original = path.join(/* turbopackIgnore: true */ source, relative);
    try {
      if (!checkedFolders.has(folder)) {
        await documentDirectory(
          path.join(/* turbopackIgnore: true */ source, folder),
        );
        checkedFolders.add(folder);
      }
      if (!copyTo) {
        await verifyDocument(original, relative, expected);
        continue;
      }
      const copy = path.join(/* turbopackIgnore: true */ copyTo, relative);
      if (!(await lstat(original)).isFile())
        throw new Error(`Document is not a regular file: ${relative}`);
      await copyFile(original, copy, constants.COPYFILE_EXCL);
      await chmod(copy, 0o600);
      await verifyDocument(copy, relative, expected);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new Error(
          `Backup is missing a document referenced by the database snapshot: ${relative}`,
        );
      throw error;
    }
  }
}

export async function snapshotDocuments(
  render: (
    args: string[],
    files: { input: string; output: string },
  ) => Promise<unknown>,
  dump: string,
  rendered: string,
) {
  await render(
    [
      "--data-only",
      "--schema=public",
      "--table=receipts",
      "--table=inbound_emails",
      "--file=-",
    ],
    {
      input: dump,
      output: rendered,
    },
  );
  return readDocumentReferences(rendered);
}
