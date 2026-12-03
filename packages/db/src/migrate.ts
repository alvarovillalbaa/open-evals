import { readFileSync } from "node:fs";
import { Client } from "pg";
import { migrationFiles } from "./migration-files";

const url = process.env.DATABASE_URL ?? "postgres://open_evals:open_evals@127.0.0.1:54329/open_evals";
const localBootstrap = process.argv.slice(2).includes("--local-bootstrap");

if (localBootstrap && ((process.env.AUTH_MODE ?? "local") !== "local" || process.env.VERCEL)) {
  throw new Error("Local bootstrap requires AUTH_MODE=local outside a hosted runtime.");
}

async function bootstrapLocal(client: Client) {
  await client.query("begin");
  try {
    await client.query("select pg_advisory_xact_lock(hashtextextended('open-evals-local-bootstrap', 0))");
    const { rows: [profile] } = await client.query<{
      publicSchema: boolean;
      hostedRoles: boolean;
      publicRelations: boolean;
      legacyTables: boolean;
      secretType: string | null;
      hostedStorage: boolean;
      rlsEnabled: boolean;
    }>(`
      select
        coalesce(current_schema() = 'public', false) as "publicSchema",
        exists(select 1 from pg_roles where rolname in ('anon', 'authenticated')) as "hostedRoles",
        exists(select 1 from pg_class where relnamespace = to_regnamespace('public')
          and relkind in ('r', 'p', 'v', 'm', 'f')) as "publicRelations",
        (to_regclass('public.workspaces') is not null and to_regclass('public.project_api_keys') is not null
          and to_regclass('public.ingest_jobs') is not null) as "legacyTables",
        (select format_type(atttypid, atttypmod) from pg_attribute
          where attrelid = to_regclass('public.connection_secrets') and attname = 'encrypted_payload'
            and not attisdropped) as "secretType",
        (to_regclass('public.auth_accounts') is not null and to_regclass('public.auth_sessions') is not null
          and to_regclass('public.workflow_runs') is not null and to_regclass('public.approval_requests') is not null
          and exists(select 1 from pg_attribute where attrelid = to_regclass('public.project_api_keys')
            and attname = 'scopes' and not attisdropped)) as "hostedStorage",
        coalesce((select relrowsecurity from pg_class where oid = to_regclass('public.workspaces')), false) as "rlsEnabled"
    `);

    if (!profile.publicSchema || profile.hostedRoles) {
      throw new Error("Use a dedicated development database with public as its default schema and without browser roles.");
    }

    let files: string[];
    if (!profile.publicRelations) {
      files = migrationFiles;
    } else if (profile.legacyTables && profile.secretType === "bytea" && !profile.hostedStorage) {
      files = migrationFiles.slice(1);
    } else if (profile.legacyTables && profile.secretType === "jsonb" && profile.hostedStorage) {
      // The hosted-integrations migration converts the legacy bytea column once.
      files = profile.rlsEnabled ? [] : migrationFiles.slice(2);
    } else {
      throw new Error("Local bootstrap could not identify this database schema. Use an empty development database.");
    }
    for (const file of files) await client.query(readFileSync(file, "utf8"));
    await client.query("commit");
    return files.length;
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

const client = new Client({ connectionString: url, ...(localBootstrap ? { connectionTimeoutMillis: 10_000 } : {}) });
await client.connect();
try {
  if (localBootstrap) {
    const applied = await bootstrapLocal(client);
    console.log(applied === 0 ? "Local database already initialized." : `Applied ${applied} open-evals migrations.`);
  } else {
    for (const file of migrationFiles) await client.query(readFileSync(file, "utf8"));
    console.log(`Applied ${migrationFiles.length} open-evals migrations.`);
  }
} finally {
  await client.end();
}
