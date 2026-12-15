package storagepg_test

import (
	"bytes"
	"errors"
	"testing"

	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
)

func TestUpgradeRegistersLegacyRepairSetAtomically(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	key := bytes.Repeat([]byte{7}, 32)
	if _, err := openTestStore(t, pool, key); err != nil {
		t.Fatal(err)
	}
	const files = 640
	if _, err := pool.Exec(ctx, `ALTER TABLE mpcrm_filestore.repairs DROP COLUMN job_id,
 ADD COLUMN due timestamptz NOT NULL DEFAULT clock_timestamp(),ADD COLUMN token text,ADD COLUMN attempts integer NOT NULL DEFAULT 0;
 INSERT INTO mpcrm_filestore.incidents(purpose,target_id,first_failure,warned) VALUES('files','local',now()-interval '2 hours',true);
 ALTER TABLE mpcrm_jobs.jobs ADD CONSTRAINT reject_repair CHECK(kind<>'storage.repair');
 CREATE SCHEMA migration_probe;
 CREATE TABLE migration_probe.batches(size bigint NOT NULL);
 CREATE FUNCTION migration_probe.log_batch() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
  INSERT INTO migration_probe.batches SELECT count(*) FROM inserted;
  RETURN NULL;
 END $$;
 CREATE TRIGGER count_batch AFTER INSERT ON mpcrm_jobs.jobs
 REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION migration_probe.log_batch()`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `WITH pending AS (
 INSERT INTO mpcrm_filestore.files(id,purpose,size,sha256,primary_id,primary_ready,replica_ready)
 SELECT gen_random_uuid(),'files',0,repeat('b',64),'local',false,false FROM generate_series(1,$1::integer) RETURNING id)
 INSERT INTO mpcrm_filestore.repairs(file_id,target_id,purpose,token,attempts) SELECT id,'local','files','old-lease',2 FROM pending`, files); err != nil {
		t.Fatal(err)
	}

	// The trigger rejects attempts to enqueue these repairs. A read-only
	// startup must report the pending upgrade without running the transfer.
	rules := storage.NewAdapters(&storageadapter.Local{})
	if _, err := fixtureService(t, pool).LoadFileStore(ctx, key, rules); !errors.Is(err, postgres.ErrServiceMigrationRequired) {
		t.Fatal("load must leave the legacy queue for migration", err)
	}
	if _, err := openTestStore(t, pool, key); err == nil {
		t.Fatal("queue rejected new jobs but upgrade succeeded")
	}
	var legacy bool
	var count int
	if err := pool.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM pg_attribute WHERE attrelid='mpcrm_filestore.repairs'::regclass AND attname='job_id' AND NOT attisdropped),
 (SELECT count(*) FROM mpcrm_filestore.repairs WHERE token='old-lease' AND attempts=2)`).Scan(&legacy, &count); err != nil || !legacy || count != files {
		t.Fatal("failed upgrade changed legacy repairs", legacy, count, err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE mpcrm_jobs.jobs DROP CONSTRAINT reject_repair`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := openTestStore(t, pool, key); err != nil {
			t.Fatal(err)
		}
	}
	var statements, largest, queued int
	if err := pool.QueryRow(ctx, `SELECT count(*),max(size),
 (SELECT count(*) FROM mpcrm_filestore.repairs r JOIN mpcrm_jobs.jobs j ON j.id=r.job_id
 WHERE j.group_id='storage' AND j.kind='storage.repair' AND j.state='queued') FROM migration_probe.batches`).Scan(&statements, &largest, &queued); err != nil {
		t.Fatal(err)
	}
	if statements != 1 || largest != files || queued != files {
		t.Fatalf("migration generated %d queue inserts (largest %d) for %d linked jobs, want one insert for %d", statements, largest, queued, files)
	}
}
