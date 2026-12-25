"""DAG snapshots and separately bound asset identities survive backup validation."""

import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

from mio_server.backups import Backups
from mio_server.backups.database import JOB_COLUMNS, validate_databases, validate_schema
from mio_server.backups.models import BackupOptions
from mio_server.jobs import ItemSpec, JobEngine
from mio_server.jobs.types import JOB_SCHEMA_VERSION, SCHEMA

from .api_harness import ApiCase
from .test_jobs import drain


class DiaryBackupTests(ApiCase):
    def completed_dag(self):
        asset = self.ctx.assets.put(b"diary backup retained image")

        class Executor:
            def execute(self, ctx):
                ctx.bind_input({"asset_id": asset.id})
                return {"asset_id": asset.id}

        self.ctx.engine.register("diary.backup", Executor())
        job = self.ctx.engine.submit(
            "diary.backup",
            [
                ItemSpec(input={}),
                ItemSpec(
                    input={"refs": [{"asset_id": "__panel_ref:opening__"}]},
                    depends_on=(0,),
                ),
            ],
        )
        self.assertEqual(drain(self.ctx.engine, job["id"])["state"], "completed")
        return job

    def test_backup_retains_bound_asset_without_treating_placeholder_as_missing_asset(self):
        self.completed_dag()
        service = Backups(self.ctx)
        backup = service.export(BackupOptions())
        inspection = Backups.inspect(service.download(backup.id))
        self.assertEqual(inspection.manifest.jobs_schema_version, JOB_SCHEMA_VERSION)
        self.assertEqual((inspection.job_count, inspection.asset_count), (1, 1))

    def test_backup_rejects_cyclic_or_mismatched_dependency_metadata(self):
        job = self.completed_dag()
        for instance in self.ctx.store.list_docs("instance"):
            instance.enabled = False
            self.ctx.store.put_doc(instance)
        with self.ctx.engine.db:
            self.ctx.engine.db.execute(
                "UPDATE job_items SET depends_on = '[1]' WHERE job_id = ? AND idx = 0",
                (job["id"],),
            )
        with self.assertRaisesRegex(ValueError, "dependencies"):
            validate_databases(self.ctx.store._conn, self.ctx.engine.db)

    def test_migrated_schema_is_accepted_by_strict_backup_schema_validation(self):
        old_schema = SCHEMA.replace(
            ",\n    has_dependencies INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 0",
            "",
        ).replace(
            "    depends_on TEXT NOT NULL DEFAULT '[]', bound_input_json TEXT,\n"
            "    auto_retries INTEGER NOT NULL DEFAULT 0, retry_after REAL, ",
            "    ",
        )
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "jobs.sqlite"
            with closing(sqlite3.connect(path)) as db:
                db.executescript(old_schema)
            engine = JobEngine(path, autostart=False)
            try:
                validate_schema(engine.db, JOB_COLUMNS)
            finally:
                engine.close()
