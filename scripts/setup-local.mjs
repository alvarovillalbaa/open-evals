import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const defaultDatabase = "postgres://open_evals:open_evals@127.0.0.1:54329/open_evals";
const configuredDatabase = process.env.DATABASE_URL ?? process.env.POSTGRES_URL;

if ((process.env.AUTH_MODE ?? "local") !== "local" || process.env.VERCEL
    || (configuredDatabase === undefined && process.env.SUPABASE_DB_URL !== undefined)) {
  console.error("setup:local requires a dedicated development database and AUTH_MODE=local.");
  process.exit(1);
}
if (configuredDatabase !== undefined && !configuredDatabase.trim()) {
  console.error("Set a valid development DATABASE_URL or unset it to use Docker Compose.");
  process.exit(1);
}

const env = { ...process.env, DATABASE_URL: configuredDatabase ?? defaultDatabase };

function run(command, args, failure) {
  const result = spawnSync(command, args, { stdio: "inherit", env });
  if (result.status !== 0) {
    console.error(failure);
    process.exit(result.status ?? 1);
  }
}

if (configuredDatabase === undefined || configuredDatabase === defaultDatabase) {
  console.log("Waiting for local PostgreSQL from Docker Compose...");
  run("docker", ["compose", "up", "--detach", "--wait", "--wait-timeout", "60", "postgres"],
    "PostgreSQL did not become ready. Start a development database and set DATABASE_URL to use it.");
}

run("pnpm", ["db:migrate", "--local-bootstrap"], "Could not initialize the local database.");
run("pnpm", ["db:seed"], "Could not seed the demo workspace.");
for (const dirname of [".data/artifacts", ".data/imports", ".data/exports"]) mkdirSync(dirname, { recursive: true });
console.log("Local setup complete. Use the same DATABASE_URL when starting pnpm dev.");
