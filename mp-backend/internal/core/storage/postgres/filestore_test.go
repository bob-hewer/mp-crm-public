package storagepg_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/config"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/storage"
	storagepg "mpcrm/internal/core/storage/postgres"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
)

func TestFileStoreDestinationsRemainStable(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	key := bytes.Repeat([]byte{7}, 32)
	s, err := openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Prepare(ctx, storage.Config{Type: "local", Root: "../invalid"}); err == nil {
		t.Fatal("provider did not reject invalid root during preparation")
	}
	assignments, err := s.ListAssignments(ctx)
	if err != nil || len(assignments) != 3 {
		t.Fatal(assignments, err)
	}
	for _, a := range assignments {
		if a.PrimaryID != "local" || a.ReplicaID != "" {
			t.Fatal(a)
		}
	}
	c := storage.Config{Type: "local", Root: "private-test-folder"}
	remote, err := s.CreateConnection(ctx, "second", c)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.CreateConnection(ctx, "alias", c); !errors.Is(err, storage.ErrConflict) {
		t.Fatalf("duplicate destination: %v", err)
	}
	if err = s.RotateConnection(ctx, remote.ID, storage.Config{Type: "local", Root: "moved"}); !errors.Is(err, storage.ErrConflict) {
		t.Fatalf("physical target retargeted: %v", err)
	}
	if err = s.RotateConnection(ctx, remote.ID, c); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListConnections(ctx)
	if err != nil || len(list) != 2 {
		t.Fatal(list, err)
	}
	for _, entry := range list {
		if entry.Config.Type != "" {
			t.Fatal("list discloses config")
		}
	}
	encoded, err := json.Marshal(remote)
	if err != nil || bytes.Contains(encoded, []byte(c.Root)) {
		t.Fatal("JSON discloses config", err)
	}
	var sealed []byte
	if err = pool.QueryRow(ctx, `SELECT config FROM mpcrm_filestore.connections WHERE id=$1`, remote.ID).Scan(&sealed); err != nil || bytes.Contains(sealed, []byte(c.Root)) {
		t.Fatal("config is not sealed", err)
	}
	other, err := openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := other.GetConnection(ctx, remote.ID)
	if err != nil || stored.Config.Root != c.Root {
		t.Fatal(stored.ID, err)
	}
	if _, err = openTestStore(t, pool, bytes.Repeat([]byte{8}, 32)); err == nil {
		t.Fatal("accepted wrong installation key")
	}
	a := storage.Assignment{Purpose: "files", PrimaryID: "local", ReplicaID: "local"}
	if err = s.SetAssignment(ctx, a); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal(err)
	}
	a.ReplicaID = remote.ID
	if err = s.SetAssignment(ctx, a); err != nil {
		t.Fatal(err)
	}
	if err = s.DeleteConnection(ctx, remote.ID); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("deleted assigned destination", err)
	}
	f := storage.File{ID: "11111111-1111-4111-8111-111111111111", Purpose: "files", PrimaryID: "local", ReplicaID: remote.ID, PrimaryReady: true, ReplicaReady: true, SHA256: strings.Repeat("a", 64)}
	if _, err = s.CommitFile(ctx, f); err != nil {
		t.Fatal(err)
	}
	a.ReplicaID = ""
	if err = s.SetAssignment(ctx, a); err != nil {
		t.Fatal(err)
	}
	if err = s.DeleteConnection(ctx, remote.ID); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("deleted historical destination", err)
	}
	if original, err := s.GetFile(ctx, f.ID); err != nil || original != f {
		t.Fatal(original, err)
	}
	unused, err := s.CreateConnection(ctx, "unused", storage.Config{Type: "local", Root: "unused"})
	if err != nil {
		t.Fatal(err)
	}
	if err = s.DeleteConnection(ctx, unused.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = s.GetConnection(ctx, unused.ID); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal(err)
	}
}

func TestFileStoreBlobKeySurvivesRestartAndRepair(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	key := bytes.Repeat([]byte{7}, 32)
	s, err := openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	f := storage.File{
		ID: "11111111-1111-4111-8111-111111111111", Purpose: storage.Files,
		PrimaryID: "local", PrimaryReady: true, SHA256: strings.Repeat("a", 64),
	}
	f.BlobKey = "files/_staged/" + f.ID
	if _, err := s.CommitFile(ctx, f); err != nil {
		t.Fatal(err)
	}
	if first, err := s.MarkMissing(ctx, f.ID, f.PrimaryID, ""); err != nil || first {
		t.Fatal("late failure for a different key started an incident", first, err)
	}
	if got, err := s.GetFile(ctx, f.ID); err != nil || got != f {
		t.Fatal("late failure affected the current key", got, err)
	}
	if first, err := s.MarkMissing(ctx, f.ID, f.PrimaryID, f.BlobKey); err != nil || !first {
		t.Fatal("failed to register a missing copy at the current key", first, err)
	}
	f.PrimaryReady = false
	s, err = openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetFile(ctx, f.ID); err != nil || got != f {
		t.Fatal("file placement changed on restart", got, err)
	}
	job, err := openTestJobs(t, pool).Claim(ctx, []string{storage.RepairKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	repair, err := s.RepairForJob(ctx, job.ID)
	if err != nil || repair.File != f || repair.TargetID != f.PrimaryID {
		t.Fatal("repair lost the staged key", repair, err)
	}

	setKey := func(k string) {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE mpcrm_filestore.files SET blob_key=$2 WHERE id=$1`, f.ID, k); err != nil {
			t.Fatal(err)
		}
	}
	// A worker copying the staged object cannot confirm the final location.
	f.BlobKey = "files/Заказы/Заказ № 1 - 33333333-3333-4333-8333-333333333333/Вложения/Файлы/quote - " + f.ID + ".pdf"
	setKey(f.BlobKey)
	if err := s.CompleteJobRepair(ctx, job, repair); !errors.Is(err, storage.ErrLeaseLost) {
		t.Fatal("stale worker completed a repair after relocation", err)
	}
	current, err := s.RepairForJob(ctx, job.ID)
	if err != nil || current.File != f {
		t.Fatal("repair lost the final key", current, err)
	}

	// A persisted key must still match its own file before a transfer.
	other := f
	other.ID = "22222222-2222-4222-8222-222222222222"
	other.PrimaryReady = true
	if _, err := s.CommitFile(ctx, other); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal("accepted another file's key", err)
	}
	setKey("files/_staged/" + other.ID)
	if _, err := s.GetFile(ctx, f.ID); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal("accepted mismatched key for download", err)
	}
	if _, err := s.RepairForJob(ctx, job.ID); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal("accepted mismatched key for repair", err)
	}

	setKey(f.BlobKey)
	if err := s.CompleteJobRepair(ctx, job, current); err != nil {
		t.Fatal(err)
	}
	f.PrimaryReady = true
	if got, err := s.GetFile(ctx, f.ID); err != nil || got != f {
		t.Fatal("completed repair changed the final key", got, err)
	}
}

func TestFileStoreRepairSurvivesRestartAndFencesWorkers(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	key := bytes.Repeat([]byte{6}, 32)
	s, err := openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	replica, err := s.CreateConnection(ctx, "mirror", storage.Config{Type: "local", Root: "mirror"})
	if err != nil {
		t.Fatal(err)
	}
	a := storage.Assignment{Purpose: "files", PrimaryID: "local", ReplicaID: replica.ID}
	if err = s.SetAssignment(ctx, a); err != nil {
		t.Fatal(err)
	}
	f := storage.File{ID: "11111111-1111-4111-8111-111111111111", Purpose: a.Purpose, PrimaryID: a.PrimaryID, ReplicaID: a.ReplicaID, SHA256: strings.Repeat("b", 64)}
	if _, err = s.CommitFile(ctx, f); !errors.Is(err, storage.ErrInvalid) {
		t.Fatalf("file with no copies published: %v", err)
	}
	f.PrimaryReady = true
	if first, err := s.CommitFile(ctx, f); err != nil || !first {
		t.Fatal(first, err)
	}
	f.ID = "22222222-2222-4222-8222-222222222222"
	if first, err := s.CommitFile(ctx, f); err != nil || first {
		t.Fatal(first, err)
	}
	if first, err := s.MarkMissing(ctx, f.ID, f.ReplicaID, f.BlobKey); err != nil || first {
		t.Fatal(first, err)
	}
	s, err = openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	if n, _, err := s.RepairStatus(ctx, "files", replica.ID); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	queue := openTestJobs(t, pool)
	kinds := []string{storage.RepairKind}
	j, err := queue.Claim(ctx, kinds, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	repair, err := s.RepairForJob(ctx, j.ID)
	if err != nil {
		t.Fatal(err)
	}
	// The lease belongs to the shared queue. A storage transaction cannot mark a copy
	// ready after expiry, even if another worker has not reclaimed it yet.
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET lease_until=now()-interval '1 second' WHERE id=$1`, j.ID); err != nil {
		t.Fatal(err)
	}
	if err = s.CompleteJobRepair(ctx, j, repair); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("unfenced storage update", err)
	}
	for range 2 {
		claimed, err := queue.Claim(ctx, kinds, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		repair, err := s.RepairForJob(ctx, claimed.ID)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.CompleteJobRepair(ctx, claimed, repair); err != nil {
			t.Fatal(err)
		}
		// A lost completion acknowledgment may replay, but cannot repair a different incident.
		if _, err := s.RepairForJob(ctx, claimed.ID); !errors.Is(err, storage.ErrNotFound) {
			t.Fatal(err)
		}
		result, err := queue.GetJob(ctx, claimed.ID)
		if err != nil || result.State != "succeeded" || result.Processed != 1 {
			t.Fatal("repair and queue progress must commit together", result, err)
		}
		got, err := s.GetFile(ctx, repair.File.ID)
		if err != nil || !got.PrimaryReady || !got.ReplicaReady {
			t.Fatal(got, err)
		}
	}
	if n, u, err := s.RepairStatus(ctx, "files", replica.ID); err != nil || n != 0 || u {
		t.Fatal(n, u, err)
	}
	if first, err := s.MarkMissing(ctx, f.ID, f.ReplicaID, f.BlobKey); err != nil || !first {
		t.Fatal("new incident", first, err)
	}
}

func TestFileStorePasswordRotationProtectsNamespace(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	s, err := openTestStore(t, pool, bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	c := storage.Config{Type: "webdav", Options: map[string]string{"url": "https://dav.example/team", "user": "team", "password": "secret-before"}}
	remote, err := s.CreateConnection(ctx, "team", c)
	if err != nil {
		t.Fatal(err)
	}
	c.Options["password"] = "secret-after"
	if err = s.RotateConnection(ctx, remote.ID, c); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetConnection(ctx, remote.ID)
	if err != nil || got.Config.Options["password"] != "secret-after" {
		t.Fatal("credential rotation not used", err)
	}
	c.Options["user"] = "other"
	if err = s.RotateConnection(ctx, remote.ID, c); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("account-relative URL retargeted", err)
	}
	var disclosed bool
	err = pool.QueryRow(ctx, `SELECT position(convert_to('secret-after','UTF8') IN config)>0 FROM mpcrm_filestore.connections WHERE id=$1`, remote.ID).Scan(&disclosed)
	if err != nil || disclosed {
		t.Fatal("cleartext credentials persisted", err)
	}
}

func TestFileStoreConcurrentWorkersAndIncidentLifecycle(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	s, err := openTestStore(t, pool, bytes.Repeat([]byte{9}, 32))
	if err != nil {
		t.Fatal(err)
	}
	replica, err := s.CreateConnection(ctx, "second", storage.Config{Type: "local", Root: "second"})
	if err != nil {
		t.Fatal(err)
	}
	// Each committed upload must have its own repair. All concurrent uploads to
	// the same failed destination share one incident and one first-failure notice.
	var wg sync.WaitGroup
	var starts atomic.Int64
	const count = 12
	for i := range count {
		wg.Go(func() {
			f := storage.File{ID: fmt.Sprintf("11111111-1111-4111-8111-%012x", i+1), Purpose: "files", PrimaryID: "local", PrimaryReady: true, ReplicaID: replica.ID, SHA256: strings.Repeat("d", 64)}
			first, err := s.CommitFile(ctx, f)
			if err != nil {
				t.Errorf("commit: %v", err)
				return
			}
			if first {
				starts.Add(1)
			}
		})
	}
	wg.Wait()
	if starts.Load() != 1 {
		t.Fatalf("got %d starts", starts.Load())
	}
	queue := openTestJobs(t, pool)
	var completed atomic.Int32
	for range count {
		wg.Go(func() {
			for {
				j, err := queue.Claim(ctx, []string{storage.RepairKind}, time.Minute)
				if errors.Is(err, jobs.ErrEmpty) {
					return
				}
				if err != nil {
					t.Error(err)
					return
				}
				repair, err := s.RepairForJob(ctx, j.ID)
				if err != nil {
					t.Error(err)
					return
				}
				if err = s.CompleteJobRepair(ctx, j, repair); err != nil {
					t.Error(err)
					return
				}

				completed.Add(1)
			}
		})
	}
	wg.Wait()
	if int(completed.Load()) != count {
		t.Fatal(completed.Load())
	}
	if n, _, err := s.RepairStatus(ctx, "files", replica.ID); err != nil || n != 0 {
		t.Fatal(n, err)
	}
	var incidents int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_filestore.incidents`).Scan(&incidents); err != nil || incidents != 0 {
		t.Fatal("incident not closed", incidents, err)
	}
}

func TestFileStoreRejectsHalfPublishedUploadOnQueueError(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	s, err := openTestStore(t, pool, bytes.Repeat([]byte{5}, 32))
	if err != nil {
		t.Fatal(err)
	}
	replica, err := s.CreateConnection(ctx, "second", storage.Config{Type: "local", Root: "mirror"})
	if err != nil {
		t.Fatal(err)
	}
	// Deliberately reject every new queue entry in this private database. The
	// metadata row and incident created earlier in the transaction must roll back.
	if _, err = pool.Exec(ctx, `ALTER TABLE mpcrm_filestore.repairs ADD CHECK (false)`); err != nil {
		t.Fatal(err)
	}
	f := storage.File{ID: "11111111-1111-4111-8111-111111111111", Purpose: "files", PrimaryID: "local", PrimaryReady: true, ReplicaID: replica.ID, SHA256: strings.Repeat("a", 64)}
	if first, err := s.CommitFile(ctx, f); err == nil || first {
		t.Fatal("partial upload accepted", first, err)
	}
	if _, err = s.GetFile(ctx, f.ID); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("partial row visible", err)
	}
	var n int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_filestore.incidents`).Scan(&n); err != nil || n != 0 {
		t.Fatal(n, err)
	}
}

func TestFileStoreHourWarningsIndependentOfRepairs(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	key := bytes.Repeat([]byte{9}, 32)
	s, err := openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	mirror, err := s.CreateConnection(ctx, "second", storage.Config{Type: "local", Root: "mirror"})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	const lease = time.Minute
	queue := openTestJobs(t, pool)
	var backupID string
	for i, purpose := range []string{"files", "backups"} {
		f := storage.File{ID: fmt.Sprintf("11111111-1111-4111-8111-%012x", i+1), Purpose: purpose, PrimaryID: "local", ReplicaID: mirror.ID, PrimaryReady: true, SHA256: strings.Repeat("d", 64)}
		if _, err := s.CommitFile(ctx, f); err != nil {
			t.Fatal(err)
		}
		if purpose == "backups" {
			backupID = f.ID
		}
	}
	// Future worker time cannot raise an early warning. Both actual data-copy
	// jobs remain pending to simulate an unavailable external provider.
	if _, err = s.ClaimWarning(ctx, now.Add(time.Hour), lease); !errors.Is(err, storage.ErrNotFound) {
		t.Fatalf("premature warning: %v", err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_filestore.incidents SET first_failure=statement_timestamp()-CASE WHEN purpose='files' THEN interval '2 hours' ELSE interval '1 hour' END`); err != nil {
		t.Fatal(err)
	}
	a, err := s.ClaimWarning(ctx, now, lease)
	if err != nil || a.Purpose != "files" || a.TargetID != mirror.ID || a.FirstFailure.IsZero() {
		t.Fatal(a, err)
	}
	b, err := s.ClaimWarning(ctx, now, lease)
	if err != nil || b.Purpose != "backups" {
		t.Fatal(b, err)
	}
	if _, err = s.ClaimWarning(ctx, now.Add(24*time.Hour), lease); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("claimed duplicate notice", err)
	}
	// Lose the first reporting process before it acknowledges. After the lease,
	// a restarted process can report again and fence the stale acknowledgement.
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_filestore.incidents SET warning_until=statement_timestamp()-interval '1 second' WHERE purpose='files'`); err != nil {
		t.Fatal(err)
	}
	restarted, err := openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	reclaimed, err := restarted.ClaimWarning(ctx, now, lease)
	if err != nil || reclaimed.Purpose != "files" || reclaimed.Token == a.Token {
		t.Fatal(reclaimed, err)
	}
	if err = s.AcknowledgeWarning(ctx, a); !errors.Is(err, storage.ErrLeaseLost) {
		t.Fatal("outdated warning claim", err)
	}
	if err = restarted.AcknowledgeWarning(ctx, reclaimed); err != nil {
		t.Fatal(err)
	}
	if _, err = restarted.ClaimWarning(ctx, now, lease); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("repeated acknowledged warning", err)
	}
	if count, unavailable, err := restarted.RepairStatus(ctx, "files", mirror.ID); err != nil || count != 1 || !unavailable {
		t.Fatal("acknowledging a warning changed health", count, unavailable, err)
	}
	// The destination recovers and fails again. The old incident's claim must
	// never acknowledge this new incident for the exact same purpose and target.
	for range 2 {
		j, err := queue.Claim(ctx, []string{storage.RepairKind}, lease)
		if err != nil {
			t.Fatal(err)
		}
		repair, err := restarted.RepairForJob(ctx, j.ID)
		if err != nil {
			t.Fatal(err)
		}
		if err = restarted.CompleteJobRepair(ctx, j, repair); err != nil {
			t.Fatal(err)
		}

	}
	if first, err := restarted.MarkMissing(ctx, backupID, mirror.ID, ""); err != nil || !first {
		t.Fatal(first, err)
	}
	if err = s.AcknowledgeWarning(ctx, b); !errors.Is(err, storage.ErrLeaseLost) {
		t.Fatal("old warning affected new incident", err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_filestore.incidents SET first_failure=statement_timestamp()-interval '61 minutes' WHERE purpose='backups'`); err != nil {
		t.Fatal(err)
	}
	fresh, err := restarted.ClaimWarning(ctx, now, lease)
	if err != nil || fresh.Purpose != "backups" || fresh.Token == b.Token {
		t.Fatal(fresh, err)
	}
}

// Use the application's PostgreSQL bridge against this test's private database.
// Transactions involving administrator grants use the shared IAM fixture instead.
func fixtureService(t *testing.T, pool *pgxpool.Pool) *postgres.Service {
	t.Helper()
	c := pool.Config().ConnConfig
	db, err := postgres.Open(t.Context(), config.PostgresConfig{Host: c.Host, Port: int(c.Port), User: c.User, Password: c.Password, Database: c.Database})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}
func openTestStore(t *testing.T, pool *pgxpool.Pool, key []byte) (*storagepg.FileStore, error) {
	t.Helper()
	openTestJobs(t, pool)
	return fixtureService(t, pool).OpenFileStore(t.Context(), key, storage.NewAdapters(&storageadapter.Local{}, storageadapter.WebDAV{}))
}

func TestOpenRequiresDefaultLocalRulesBeforeInstalling(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	_, err := fixtureService(t, pool).OpenFileStore(ctx, bytes.Repeat([]byte{7}, 32), storage.NewAdapters())
	if err == nil {
		t.Fatal("installed built-in connection without a matching adapter")
	}
	var installed bool
	if err := pool.QueryRow(ctx, `SELECT pg_catalog.to_regnamespace('mpcrm_filestore') IS NOT NULL`).Scan(&installed); err != nil || installed {
		t.Fatal("persisted invalid default storage", installed, err)
	}
}

func openTestJobs(t *testing.T, pool *pgxpool.Pool) *postgres.JobRepository {
	t.Helper()
	r, err := fixtureService(t, pool).OpenJobs(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestUpgradeTransfersPendingCopiesToSharedQueueOnce(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	key := bytes.Repeat([]byte{7}, 32)
	fs, err := openTestStore(t, pool, key)
	if err != nil {
		t.Fatal(err)
	}
	mirror, err := fs.CreateConnection(ctx, "mirror", storage.Config{Type: "local", Root: "other"})
	if err != nil {
		t.Fatal(err)
	}
	f := storage.File{ID: "11111111-1111-4111-8111-111111111111", Purpose: "files", PrimaryID: "local", PrimaryReady: true, ReplicaID: mirror.ID, SHA256: strings.Repeat("b", 64)}
	if _, err := fs.CommitFile(ctx, f); err != nil {
		t.Fatal(err)
	}
	// Reproduce the previous schema revision with an overdue incident and a
	// claimed file. Installation must retain both the file and warning history.
	_, err = pool.Exec(ctx, `DELETE FROM mpcrm_jobs.jobs;
 ALTER TABLE mpcrm_filestore.files DROP COLUMN blob_key;
 ALTER TABLE mpcrm_filestore.repairs DROP COLUMN job_id,ADD COLUMN due timestamptz NOT NULL DEFAULT clock_timestamp(),ADD COLUMN token text,ADD COLUMN attempts integer NOT NULL DEFAULT 0;
 UPDATE mpcrm_filestore.repairs SET token='old-worker',attempts=4;
 UPDATE mpcrm_filestore.incidents SET first_failure=clock_timestamp()-interval '2 hours',warned=true`)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err = openTestStore(t, pool, key); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_jobs.jobs WHERE kind='storage.repair'`).Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
	if n, aged, err := fs.RepairStatus(ctx, "files", mirror.ID); err != nil || !aged || n != 1 {
		t.Fatal(n, aged, err)
	}
	queue := openTestJobs(t, pool)
	j, err := queue.Claim(ctx, []string{storage.RepairKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	repair, err := fs.RepairForJob(ctx, j.ID)
	if err != nil || repair.File != f || repair.TargetID != mirror.ID {
		t.Fatal(repair, err)
	}
}
