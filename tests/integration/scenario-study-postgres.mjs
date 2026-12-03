import assert from "node:assert/strict";
import { createRequire } from "node:module";

const marker = "open-evals-scenario-study-created-disposable-v1";
const loadDbDependency = createRequire(new URL("../../packages/db/package.json", import.meta.url));

export async function useScenarioStudyPostgres(t, connectionString, scopes, fixture) {
  const url = new URL(connectionString);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/oe_scenario_study_test_[a-z0-9_]{1,36}$/);
  assert.ok(url.port && url.username && !url.search && !url.hash);
  const { Client, Pool } = loadDbDependency("pg");
  const connection = { connectionString, ssl: false, connectionTimeoutMillis: 5000,
    statement_timeout: 15000, query_timeout: 17000 };
  const inspector = new Client({ ...connection, application_name: "scenario_study_inspector" });
  const pool = new Pool({ ...connection, application_name: "scenario_study_workspace", max: 3 });
  const workspaces = scopes.map(scope => scope.workspaceId);
  const actors = scopes.map(scope => scope.actorId);
  let created = false;
  await inspector.connect();
  t.after(async () => {
    try {
      if (created) {
        await inspector.query("delete from workspaces where id = any($1::text[])", [workspaces]);
        await inspector.query("delete from users where id = any($1::text[])", [actors]);
        const { rows: [remaining] } = await inspector.query(`select
          (select count(*) from workspaces where id = any($1::text[])) as workspaces,
          (select count(*) from workflow_runs where workspace_id = any($1::text[])) as runs,
          (select count(*) from users where id = any($2::text[])) as users`, [workspaces, actors]);
        assert.deepEqual(remaining, { workspaces: "0", runs: "0", users: "0" });
      }
    } finally {
      await Promise.all([inspector.end(), pool.end()]);
    }
  });
  const { rows: [identity] } = await inspector.query(`select current_database() as name,
    shobj_description(oid, 'pg_database') as marker, host(inet_server_addr()) as address,
    pg_get_userbyid(datdba) = current_user as owned
    from pg_database where datname = current_database()`);
  assert.deepEqual(identity, { name: url.pathname.slice(1), marker, address: url.hostname, owned: true });
  await inspector.query("begin");
  try {
    for (const { workspaceId, actorId } of scopes) {
      await inspector.query("insert into users (id, email, name) values ($1, $2, 'Scenario study fixture')",
        [actorId, actorId + "@scenario-study.invalid"]);
      await inspector.query("insert into workspaces (id, name, mode) values ($1, 'Scenario study fixture', 'local')", [workspaceId]);
      await inspector.query("insert into workspace_memberships (workspace_id, user_id, role) values ($1, $2, 'owner')",
        [workspaceId, actorId]);
    }
    await inspector.query("commit");
    created = true;
  } catch (error) {
    await inspector.query("rollback");
    throw error;
  }

  fixture.transaction = async operation => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const value = await operation(client);
      await client.query("commit");
      return value;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  };
  const snapshot = async () => (await inspector.query(`select to_jsonb(r) as run, to_jsonb(e) as event
    from workflow_runs r join workflow_events e on e.workflow_run_id = r.id
    where r.workspace_id = any($1::text[]) order by r.id, e.id`, [workspaces])).rows;
  t.diagnostic(`Verified guarded PostgreSQL database ${identity.name} with a separate readback connection`);
  return snapshot;
}
