"""Verify the inspection and existing workspace RLS on a disposable PostgreSQL cluster."""

import hashlib
import json
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[2]
PG_BIN = Path(os.environ.get("OPEN_EVALS_POSTGRES_BIN", "/usr/bin"))
INSPECTION = ROOT / "scripts/inspect-workspace-db.sql"
ADMIN = "local_probe_owner"
RUNTIME = "local_probe_app"
SETUP_INSTALL = os.environ.get("OPEN_EVALS_TEST_SETUP_INSTALL")


def migration(name):
    source = f"packages/db/migrations/{name}.sql"
    path = ROOT / source
    if path.is_file():
        return path.read_text()
    # Read the indexed file only when Git marks it omitted by sparse checkout.
    listed = subprocess.check_output(["git", "ls-files", "-t", "--", source], cwd=ROOT, text=True)
    if listed != f"S {source}\n":
        raise FileNotFoundError(path)
    return subprocess.check_output(["git", "show", f":{source}"], cwd=ROOT, text=True)


class WorkspaceDatabaseInspection(unittest.TestCase):
    def command(self, program, args, **kwargs):
        env = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
        result = subprocess.run(
            [str(PG_BIN / program), *args], capture_output=True, text=True, timeout=30, env=env, **kwargs
        )
        self.assertEqual(result.returncode, 0, result.stderr[-4000:])
        return result.stdout.strip()

    def sql(self, statement, *, user=ADMIN, database="postgres"):
        return self.command(
            "psql",
            ["-X", "-qAtw", "-v", "ON_ERROR_STOP=1", "-h", str(self.scratch),
             "-p", "5432", "-U", user, "-d", database],
            input=statement,
        )

    @contextmanager
    def postgres(self):
        with tempfile.TemporaryDirectory(prefix="oe-pg-") as scratch:
            self.scratch = Path(scratch)
            pgdata = self.scratch / "data"
            self.command("initdb", ["-D", str(pgdata), "-U", ADMIN, "--auth=trust",
                                    "--locale=C", "--encoding=UTF8", "--no-sync"])
            options = f"-c listen_addresses='' -k {shlex.quote(scratch)} -p 5432"
            try:
                self.command("pg_ctl", ["start", "-w", "-t", "15", "-D", str(pgdata),
                                        "-l", str(self.scratch / "postgres.log"), "-o", options])
                yield pgdata
            finally:
                if (pgdata / "postmaster.pid").exists():
                    self.command("pg_ctl", ["stop", "-w", "-t", "15", "-m", "fast", "-D", str(pgdata)])
            self.assertFalse((self.scratch / ".s.PGSQL.5432").exists())
        self.assertFalse(self.scratch.exists())

    def test_existing_migration_and_grant_inspection(self):
        with self.postgres() as pgdata:
            report = self.check_database()
            report["scratchAllocatedBytes"] = sum(file.stat().st_blocks * 512 for file in pgdata.rglob("*") if file.is_file())
        print(json.dumps(report, sort_keys=True))

    @unittest.skipUnless(SETUP_INSTALL, "set OPEN_EVALS_TEST_SETUP_INSTALL to the dependency installation root")
    def test_local_setup_replays_seed_and_resumes_legacy_migrations(self):
        with self.postgres():
            work = self.scratch / "setup"
            for name in (
                "package.json", "scripts/setup-local.mjs", "packages/db/src/migrate.ts",
                "packages/db/src/migration-files.ts", "packages/db/src/seed.ts",
            ):
                source = ROOT / name
                path = work / name
                path.parent.mkdir(parents=True, exist_ok=True)
                if source.is_file():
                    shutil.copyfile(source, path)
                else:
                    listed = subprocess.check_output(["git", "ls-files", "-t", "--", name], cwd=ROOT, text=True)
                    self.assertEqual(listed, f"S {name}\n")
                    path.write_bytes(subprocess.check_output(["git", "show", f":{name}"], cwd=ROOT))

            for name in ("0001_init", "0002_hosted_integrations", "0003_supabase_hosted_auth_rls"):
                path = work / f"packages/db/migrations/{name}.sql"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(migration(name))
            install = Path(SETUP_INSTALL).resolve()
            for name in ("node_modules", "packages/db/node_modules"):
                if (install / name).is_dir():
                    (work / name).symlink_to(install / name, target_is_directory=True)

            bin_dir = work / "bin"
            bin_dir.mkdir()
            docker = bin_dir / "docker"
            docker.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >"$DOCKER_LOG"\nexit 19\n')
            docker.chmod(0o700)
            env = {
                "PATH": os.pathsep.join([str(bin_dir), str(install / "node_modules/.bin"), os.environ["PATH"]]),
                "HOME": str(work), "AUTH_MODE": "local", "DOCKER_LOG": str(work / "docker-calls"),
            }

            def setup(database, status=0, *, auth_mode="local", database_key="DATABASE_URL"):
                target = {**env, "AUTH_MODE": auth_mode}
                if database is not None:
                    target[database_key] = f"postgresql://{ADMIN}@localhost/{database}?host={quote(str(self.scratch), safe='')}"
                result = subprocess.run(["pnpm", "setup:local"], cwd=work, env=target,
                                        capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, status, result.stdout + result.stderr)
                return result.stdout + result.stderr

            self.assertIn("requires a dedicated development database", setup("postgres", 1, auth_mode="hosted"))
            self.assertIn("Applied 3 open-evals migrations", setup("postgres"))
            self.sql("update workspaces set name = 'Edited demo name' where id = 'ws_demo';")
            self.assertIn("Local database already initialized", setup("postgres", database_key="POSTGRES_URL"))
            self.assertEqual(self.sql("select count(*) from workspaces where id = 'ws_demo';"), "1")
            self.assertEqual(self.sql("select name from workspaces where id = 'ws_demo';"), "Edited demo name")
            self.assertEqual(self.sql("select count(*) from dataset_rows where id = 'row_golden_001';"), "1")
            example = json.loads((ROOT / "apps/cli/examples/local-workspace-eval.json").read_text())
            self.assertEqual(
                self.sql("select dataset_version_id from dataset_rows where id = 'row_golden_001';"),
                example["datasetVersionId"],
            )
            self.assertEqual(
                json.loads(self.sql("select expected_output from dataset_rows where id = 'row_golden_001';")),
                example["outputs"][0]["output"],
            )
            self.assertTrue((work / ".data/artifacts").is_dir())
            self.assertFalse((work / "docker-calls").exists())

            self.sql("create database legacy")
            self.sql(migration("0001_init"), database="legacy")
            self.sql("""
                insert into workspaces (id, name) values ('legacy-workspace', 'Legacy');
                insert into connections (id, workspace_id, kind, name)
                  values ('legacy-connection', 'legacy-workspace', 'fixture', 'Fixture connection');
                insert into connection_secrets (id, connection_id, encrypted_payload)
                  values ('legacy-secret', 'legacy-connection', convert_to('fixture', 'UTF8'));
            """, database="legacy")
            self.assertIn("Applied 2 open-evals migrations", setup("legacy"))
            self.assertIn("Local database already initialized", setup("legacy"))
            self.assertEqual(self.sql(
                "select encrypted_payload ->> 'legacy' from connection_secrets where id = 'legacy-secret';",
                database="legacy",
            ), "Zml4dHVyZQ==")

            self.sql("create database integrations")
            for name in ("0001_init", "0002_hosted_integrations"):
                self.sql(migration(name), database="integrations")
            self.assertIn("Applied 1 open-evals migrations", setup("integrations"))
            self.assertEqual(self.sql(
                "select relrowsecurity from pg_class where oid = 'public.workspaces'::regclass;",
                database="integrations",
            ), "t")

            self.sql("create database unrelated")
            self.sql("create table unrelated_project (id text primary key);", database="unrelated")
            self.assertIn("could not identify this database schema", setup("unrelated", 1))
            self.assertEqual(self.sql("select to_regclass('public.workspaces');", database="unrelated"), "")

            self.assertIn("PostgreSQL did not become ready", setup(None, 19))
            self.assertEqual((work / "docker-calls").read_text().strip(),
                             "compose up --detach --wait --wait-timeout 60 postgres")

            self.sql("create database browser_roles_target")
            self.sql("create role authenticated nologin")
            self.assertIn("without browser roles", setup("browser_roles_target", 1))
            self.assertEqual(self.sql("select to_regclass('public.workspaces');", database="browser_roles_target"), "")

    def check_database(self):
        inspection = INSPECTION.read_text()
        empty = json.loads(self.sql(inspection))
        self.assertFalse(any(table["exists"] for table in empty["protectedTables"]))
        self.assertEqual(empty["browserRoles"], [])
        self.assertEqual(empty["browserPrivileges"], [])
        self.assertEqual(empty["directPublicBrowserTableGrants"], [])
        self.assertTrue(empty["currentRole"]["superuser"])

        self.sql(migration("0001_init"))
        self.sql(migration("0002_hosted_integrations"))
        hosted_migration = migration("0003_supabase_hosted_auth_rls")
        self.sql(hosted_migration)
        private = json.loads(self.sql(inspection))
        self.assertTrue(all(table["exists"] for table in private["protectedTables"]))
        self.assertEqual(private["browserRoles"], [])
        self.assertEqual(private["browserPrivileges"], [])
        self.sql(f"""
            create role anon nologin;
            create role authenticated nologin;
            create role {RUNTIME} login;
            create or replace function auth.uid() returns uuid language sql stable
              as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;
            grant usage on schema auth to authenticated;
            create table public.unrelated_fixture (id text primary key);
            grant select on public.unrelated_fixture to anon, authenticated;
        """)
        unrelated_check = """
            select string_agg(has_table_privilege(role, 'public.unrelated_fixture', 'SELECT')::text, ','
              order by role) from (values ('anon'), ('authenticated')) as browser_roles(role);
        """
        self.assertEqual(self.sql(unrelated_check), "true,true")
        before = json.loads(self.sql(inspection, user=RUNTIME))
        self.assertEqual(before["directPublicBrowserTableGrants"], [
            {"role": role, "table": "unrelated_fixture", "privileges": ["SELECT"]}
            for role in ("anon", "authenticated")
        ])
        self.sql(hosted_migration)
        self.assertEqual(self.sql(unrelated_check), "false,false")
        # Exercise scope on ordinary project data under the same role policies.
        self.sql("""
            insert into workspaces (id, name) values ('red', 'Red'), ('blue', 'Blue');
            insert into workspace_memberships (workspace_id, user_id, role) values
              ('red', '00000000-0000-4000-8000-000000000001', 'editor'),
              ('blue', '00000000-0000-4000-8000-000000000002', 'viewer');
            insert into projects (id, workspace_id, name, environment) values
              ('red-project', 'red', 'Red Project', 'local'),
              ('blue-project', 'blue', 'Blue Project', 'local');
        """)
        for claim, expected in [("1", "red-project"), ("2", "blue-project"), ("3", "")]:
            visible = self.sql(f"""
                set role authenticated;
                set request.jwt.claim.sub = '00000000-0000-4000-8000-00000000000{claim}';
                select id from projects order by id;
            """)
            self.assertEqual(visible, expected)

        observed = json.loads(self.sql(inspection, user=RUNTIME))
        self.assertEqual(observed["browserRoles"], ["anon", "authenticated"])
        self.assertFalse(observed["currentRole"]["superuser"])
        self.assertFalse(observed["currentRole"]["bypassRls"])
        self.assertTrue(all(table["exists"] for table in observed["protectedTables"]))
        self.assertTrue(all(not table["currentRoleHasSelect"] for table in observed["protectedTables"]))
        self.assertTrue(all(not table["currentRoleInheritsOwner"] for table in observed["protectedTables"]))
        self.assertNotIn("unrelated_fixture", {grant["table"] for grant in observed["directPublicBrowserTableGrants"]})
        writes = {row["table"] for row in observed["browserPrivileges"] if row["hasWriteGrant"]}
        self.assertEqual(writes, {
            "approval_requests", "audit_events", "eval_runs", "queue_messages", "run_plans", "workflow_runs",
        })
        self.assertTrue(all(row["role"] == "authenticated" for row in observed["browserPrivileges"]))
        self.sql("""
            create role fixture_column_reader nologin;
            grant select (status), update (status) on prompt_versions to fixture_column_reader;
            grant fixture_column_reader to authenticated;
        """)
        changed = json.loads(self.sql(inspection, user=RUNTIME))
        self.assertIn({
            "role": "authenticated", "table": "prompt_versions", "hasReadGrant": True, "hasWriteGrant": True,
        }, changed["browserPrivileges"])
        return {
            "postgresVersion": self.sql("show server_version;"),
            "hostedMigrationSha256": hashlib.sha256(hosted_migration.encode()).hexdigest(),
            "browserWriteGrantsInProtectedTables": sorted(writes),
            "scopedProjectReads": {"editor": 1, "viewer": 1, "nonMember": 0},
            "existingUnrelatedTableGrantsRevoked": True,
            "inheritedColumnOnlyGrantsDetected": True,
            "privatePostgresHasNoBrowserRoles": True,
        }


if __name__ == "__main__":
    unittest.main()
