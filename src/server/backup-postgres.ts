import { spawn, spawnSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import { dockerCommand } from "./docker";

type Tool = "pg_dump" | "pg_restore" | "psql";

const compose = ["compose", "--env-file", ".env.local", "exec", "-T", "db"];

export function postgresTools(databaseUrl: string, required: Tool[]) {
  const url = new URL(databaseUrl);
  const database = decodeURIComponent(url.pathname.slice(1));
  const username = decodeURIComponent(url.username);
  if (
    !["postgresql:", "postgres:"].includes(url.protocol) ||
    !database ||
    !username ||
    !url.hostname ||
    url.hostname.includes(",") ||
    url.searchParams.has("host") ||
    url.searchParams.has("hostaddr") ||
    url.searchParams.has("dbname") ||
    url.searchParams.has("user")
  ) {
    throw new Error(
      "DATABASE_URL must explicitly identify one PostgreSQL host, database and user.",
    );
  }

  const local = required.every(
    (tool) => spawnSync(tool, ["--version"], { stdio: "ignore" }).status === 0,
  );
  const fallback = !local;
  const password =
    url.searchParams.get("password") ?? decodeURIComponent(url.password);
  url.password = "";
  url.searchParams.delete("password");
  // URLSearchParams encodes spaces as '+', which libpq reads literally.
  url.search = url.search.replaceAll("+", "%20");
  const env = { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: "10" };

  if (fallback) {
    for (const tool of required) {
      const command = dockerCommand([...compose, tool, "--version"]);
      if (
        spawnSync(command.command, command.args, {
          stdio: "ignore",
          timeout: 10000,
        }).status !== 0
      ) {
        throw new Error(
          `PostgreSQL client tool ${tool} is unavailable locally and in the Compose db service.`,
        );
      }
    }
  }

  function run(
    tool: Tool,
    args: string[],
    files: { input?: string; output?: string } = {},
  ) {
    // Colima builds its shell command as part of dockerCommand, so include
    // all arguments before resolving the executable.
    const command = fallback
      ? dockerCommand([...compose, tool, ...args])
      : { command: tool, args };
    const child = spawn(
      /* turbopackIgnore: true */ command.command,
      command.args,
      {
        env,
        stdio: [
          files.input ? "pipe" : "ignore",
          files.output ? "pipe" : "ignore",
          "pipe",
        ],
      },
    );
    let detail = "";
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      detail = (detail + chunk).slice(-4096);
    });
    const exit = new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else
          reject(new Error(`${tool} failed (exit ${code}): ${detail.trim()}`));
      });
    });
    const io: Promise<void>[] = [];
    if (files.input)
      io.push(
        pipeline(createReadStream(files.input), child.stdin!).catch(
          (error: NodeJS.ErrnoException) => {
            // A filtered pg_restore can exit before consuming the whole dump.
            // On early exit, use the tool's status and error output.
            if (
              error.code !== "EPIPE" &&
              error.code !== "ERR_STREAM_PREMATURE_CLOSE"
            )
              throw error;
          },
        ),
      );
    if (files.output)
      io.push(
        pipeline(
          child.stdout!,
          createWriteStream(files.output, { mode: 0o600 }),
        ),
      );
    return Promise.all([exit, ...io]).catch(async (error) => {
      child.kill();
      await Promise.allSettled([exit, ...io]);
      throw error;
    });
  }

  // Force the fallback to use the service's local socket. The caller must
  // prove it reaches DATABASE_URL using a snapshot or advisory lock.
  const connection = fallback
    ? [
        "--host=/var/run/postgresql",
        "--username",
        username,
        "--dbname",
        database,
      ]
    : ["--dbname", url.toString()];

  return {
    run,
    connection,
    async withTarget<T>(fn: (client: pg.Client) => Promise<T>) {
      const client = new pg.Client({
        connectionString: databaseUrl,
        connectionTimeoutMillis: 10000,
      });
      // A dropped connection invalidates its verification lock or snapshot.
      client.on("error", () => {});
      try {
        await client.connect();
        return await fn(client);
      } finally {
        await client.end();
      }
    },
  };
}
