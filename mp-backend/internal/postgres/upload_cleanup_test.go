package postgres

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"

	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	storagepg "mpcrm/internal/core/storage/postgres"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
)

type testBlobRemoval func(context.Context, storage.File) error

func (f testBlobRemoval) RemoveBlobs(ctx context.Context, file storage.File) error {
	return f(ctx, file)
}

func mirroredUploadStore(t *testing.T, db *Service, root string) (*storagepg.FileStore, *storage.Service, storage.Connection) {
	t.Helper()
	ctx := t.Context()
	driver := storage.NewAdapters(&storageadapter.Local{LocalRoot: root})
	store, err := db.OpenFileStore(ctx, make([]byte, 32), driver)
	if err != nil {
		t.Fatal(err)
	}
	files := storage.NewService(store, driver, nil)
	mirror, err := store.CreateConnection(ctx, "mirror", storage.Config{Type: "local", Root: "mirror"})
	if err != nil {
		t.Fatal(err)
	}
	if err = store.SetAssignment(ctx, storage.Assignment{Purpose: storage.Files, PrimaryID: "local", ReplicaID: mirror.ID}); err != nil {
		t.Fatal(err)
	}
	return store, files, mirror
}

func TestUploadCleanupTracksFailedCommitAndRetries(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	note := fCreate(t, repo, p, "Note", map[string]any{"name": "comment"})
	db := &Service{sessionPool: pool}
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = queue.EnsureUploadCleanup(ctx); err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	store, files, mirror := mirroredUploadStore(t, db, root)
	var reserved storage.File
	stage := func(ctx context.Context, f storage.File) error {
		reserved = f
		return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `INSERT INTO `+recordUploads+`(id,owner_id,object_key,field_key,meta)
 VALUES($1,$2,'Note','attachment',$3)`, f.ID, p.SubjectID, f); err != nil {
				return err
			}
			return pinUpload(ctx, tx, f)
		})
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	claim := func() jobs.Job {
		t.Helper()
		j, err := queue.Claim(ctx, []string{UploadCleanupKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		return j
	}
	tick := func() jobs.Job {
		t.Helper()
		exec(`UPDATE mpcrm_jobs.schedules SET next_run=now()-interval '1 minute' WHERE id=$1`, uploadCleanupSchedule)
		if err := queue.Tick(ctx); err != nil {
			t.Fatal(err)
		}
		return claim()
	}
	// Fail after both successful PUTs. The immutable file row and its
	// locations do not exist, so only the preliminary receipt can recover it.
	exec(`ALTER TABLE mpcrm_filestore.files ADD CONSTRAINT test_commit_failure CHECK(false) NOT VALID`)
	if _, err = files.UploadPrepared(ctx, storage.Files, strings.NewReader("orphan"), stage); err == nil {
		t.Fatal("commit should fail")
	}
	failed := reserved
	exec(`ALTER TABLE mpcrm_filestore.files DROP CONSTRAINT test_commit_failure`)
	exec(`INSERT INTO `+commentUploads+`(file_id,record_id,owner_id) VALUES($1,$2,$3)`, failed.ID, note.ID, p.SubjectID)
	checkCopies := func(present bool) {
		t.Helper()
		for _, dir := range []string{"", "mirror"} {
			data, err := os.ReadFile(filepath.Join(root, dir, storage.Files, failed.ID))
			if present && (err != nil || string(data) != "orphan") || !present && !os.IsNotExist(err) {
				t.Fatal(dir, string(data), err)
			}
		}
	}
	checkCopies(true)
	if err = store.SetAssignment(ctx, storage.Assignment{Purpose: storage.Files, PrimaryID: "local"}); err != nil {
		t.Fatal(err)
	}
	if err = store.DeleteConnection(ctx, mirror.ID); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("pending destination was removable", err)
	}
	cleanup := repo.UploadCleanup(files)
	j := tick()
	step, err := cleanup(ctx, j)
	if err != nil || !step.Done || step.Processed != 0 {
		t.Fatal(step, err)
	}
	if err = queue.Finish(ctx, j, step); err != nil {
		t.Fatal(err)
	}
	checkCopies(true)
	exec("UPDATE " + recordUploads + " SET expires_at=now()-interval '1 second'")
	j = tick()
	invalid := j
	invalid.SubjectID = p.SubjectID
	if _, err = cleanup(ctx, invalid); !errors.Is(err, jobs.ErrPermanent) {
		t.Fatal(err)
	}
	// The remote provider succeeded but its acknowledgment was lost.
	interrupted := repo.UploadCleanup(testBlobRemoval(func(ctx context.Context, f storage.File) error {
		if f != failed {
			t.Fatal(f)
		}
		exec("SELECT id FROM "+recordUploads+" WHERE id=$1 FOR UPDATE NOWAIT", f.ID)
		if err := files.RemoveBlobs(ctx, f); err != nil {
			t.Fatal(err)
		}
		return storage.ErrUnavailable
	}))
	if _, err = interrupted(ctx, j); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal(err)
	}
	checkCopies(false)
	var pending bool
	if err = pool.QueryRow(ctx, `SELECT deleting AND cleanup_after>now() AND cleanup_token IS NOT NULL FROM `+recordUploads+` WHERE id=$1`, failed.ID).Scan(&pending); err != nil || !pending {
		t.Fatal(pending, err)
	}
	exec("UPDATE " + recordUploads + " SET cleanup_after=now()-interval '1 second'")
	step, err = cleanup(ctx, j)
	if err != nil || step.Processed != 1 || !step.Committed {
		t.Fatal(step, err)
	}
	if _, err = cleanup(ctx, j); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("stale job", err)
	}
	if err = store.DeleteConnection(ctx, mirror.ID); err != nil {
		t.Fatal("pending pin leaked", err)
	}
	if err = pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+recordUploads+` WHERE id=$1) OR EXISTS(SELECT FROM `+commentUploads+` WHERE file_id=$1)`, failed.ID).Scan(&pending); err != nil || pending {
		t.Fatal(pending, err)
	}

	// A real repair extends the lease before it starts a transfer. Even
	// after detachment, removal must wait until the protected period ends.
	saved, err := files.UploadPrepared(ctx, storage.Files, strings.NewReader("saved"), stage)
	if err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE `+recordUploads+` SET meta=$2,ready=true,bound_to=$3,expires_at=NULL WHERE id=$1`, saved.ID, saved, note.ID)
	if _, err = store.MarkMissing(ctx, saved.ID, "local", saved.BlobKey); err != nil {
		t.Fatal(err)
	}
	repair, err := queue.Claim(ctx, []string{storage.RepairKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if s, err := repo.FileRepair(files)(ctx, repair); err != nil || !s.Committed {
		t.Fatal(s, err)
	}
	exec(`UPDATE `+recordUploads+` SET bound_to=NULL WHERE id=$1`, saved.ID)
	j = claim()
	step, err = cleanup(ctx, j)
	if err != nil || !step.Done || step.Processed != 0 {
		t.Fatal(step, err)
	}
	if err = queue.Finish(ctx, j, step); err != nil {
		t.Fatal(err)
	}
	if _, err = store.GetFile(ctx, saved.ID); err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE `+recordUploads+` SET repair_until=now()-interval '1 second' WHERE id=$1`, saved.ID)
	if _, err = store.MarkMissing(ctx, saved.ID, "local", saved.BlobKey); err != nil {
		t.Fatal(err)
	}
	j = tick()
	step, err = cleanup(ctx, j)
	if err != nil || step.Processed != 1 || !step.Committed {
		t.Fatal(step, err)
	}
	if _, err = store.GetFile(ctx, saved.ID); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal(err)
	}
	if n, _, err := store.RepairStatus(ctx, storage.Files, "local"); err != nil || n != 0 {
		t.Fatal(n, err)
	}
	if incidents, err := store.ListIncidents(ctx); err != nil || len(incidents) != 0 {
		t.Fatal(incidents, err)
	}
	if _, err = os.Stat(filepath.Join(root, storage.Files, saved.ID)); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestUploadCleanupRepairRechecksExpiredDraft(t *testing.T) {
	for _, scenario := range []string{"live", "missing", "redisUnavailable", "leaseLost"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"files":{"type":"attachments"}}}`)}})
			db := &Service{sessionPool: pool}
			queue, err := db.OpenJobs(ctx)
			if err != nil {
				t.Fatal(err)
			}
			root := t.TempDir()
			store, files, _ := mirroredUploadStore(t, db, root)
			client, ns := draftredis.Client(t)
			forms := redis.NewDraftStore(client, ns)
			repo = repo.WithDraftExpiry(forms.DraftExpiry)
			owner := drafts.ForPrincipal(p)
			draft, err := forms.Allocate(ctx, owner, "Note", "")
			if err != nil {
				t.Fatal(err)
			}
			ref := records.Ref{Object: "Note", ID: draft.ID}
			target := storage.Target{Object: "Note", Field: "files", Name: "quote.txt", DraftID: draft.ID}
			uploads := storage.Attachments{Files: files, Claims: repo}
			receipt, err := uploads.Stage(ctx, p, target, strings.NewReader("staged"))
			if err != nil {
				t.Fatal(err)
			}

			// The next read succeeds from the replica and schedules a repair.
			primary := filepath.Join(root, storage.Files, "_staged", receipt.ID)
			if err := os.Remove(primary); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, "UPDATE "+recordUploads+" SET expires_at=now()-interval '1 minute' WHERE id=$1", receipt.ID); err != nil {
				t.Fatal(err)
			}
			if _, _, err := repo.Attachment(ctx, p, receipt.ID); err != nil {
				t.Fatal(err)
			}
			_, body, err := files.Download(ctx, storage.Files, receipt.ID)
			if err != nil {
				t.Fatal(err)
			}
			if err := body.Close(); err != nil {
				t.Fatal(err)
			}
			claim := func() jobs.Job {
				t.Helper()
				j, err := queue.Claim(ctx, []string{storage.RepairKind}, time.Minute)
				if err != nil {
					t.Fatal(err)
				}
				return j
			}
			job := claim()
			switch scenario {
			case "missing":
				// Simulate Redis TTL expiry without the explicit SQL discard.
				if err := forms.Discard(ctx, owner, ref, draft.Revision); err != nil {
					t.Fatal(err)
				}
				step, err := repo.FileRepair(files)(ctx, job)
				if err != nil || !step.Done || step.Processed != 0 {
					t.Fatal(step, err)
				}
				if err := queue.Finish(ctx, job, step); err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(primary); !os.IsNotExist(err) {
					t.Fatal("expired copy was restored", err)
				}
				if err := queue.EnsureUploadCleanup(ctx); err != nil {
					t.Fatal(err)
				}
				if _, err := pool.Exec(ctx, "UPDATE mpcrm_jobs.schedules SET next_run=now()-interval '1 minute' WHERE id=$1", uploadCleanupSchedule); err != nil {
					t.Fatal(err)
				}
				if err := queue.Tick(ctx); err != nil {
					t.Fatal(err)
				}
				cleanup, err := queue.Claim(ctx, []string{UploadCleanupKind}, time.Minute)
				if err != nil {
					t.Fatal(err)
				}
				if step, err := repo.UploadCleanup(files)(ctx, cleanup); err != nil || !step.Committed || step.Processed != 1 {
					t.Fatal("expired draft not removed", step, err)
				}
				if _, err := store.GetFile(ctx, receipt.ID); !errors.Is(err, storage.ErrNotFound) {
					t.Fatal(err)
				}
				return
			case "redisUnavailable", "leaseLost":
				first := repo.WithDraftExpiry(func(ctx context.Context, scope string, r records.Ref) (time.Time, error) {
					if scenario == "redisUnavailable" {
						return time.Time{}, records.ErrUnavailable
					}
					if _, err := pool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET lease_until=now()-interval '1 second' WHERE id=$1", job.ID); err != nil {
						t.Fatal(err)
					}
					return forms.DraftExpiry(ctx, scope, r)
				})
				step, err := first.FileRepair(files)(ctx, job)
				if step.Done || !errors.Is(err, jobs.ErrKeepRetrying) {
					t.Fatal("abandoned repair", step, err)
				}
				if _, err := os.Stat(primary); !os.IsNotExist(err) {
					t.Fatal("wrote without a valid lease or expiry check", err)
				}
				if scenario == "redisUnavailable" {
					if err := queue.Fail(ctx, job, 0, false, jobs.Failure{Code: jobs.FailureRepairPending}); err != nil {
						t.Fatal(err)
					}
				} else if !errors.Is(err, jobs.ErrLeaseLost) {
					t.Fatal(err)
				}
				next := claim()
				if next.ID != job.ID || next.Token == job.Token {
					t.Fatal("repair was not reclaimed")
				}
				job = next
			}

			step, err := repo.FileRepair(files)(ctx, job)
			if err != nil || !step.Committed || step.Processed != 1 {
				t.Fatal("live draft repair did not commit", step, err)
			}
			if data, err := os.ReadFile(primary); err != nil || string(data) != "staged" {
				t.Fatal("primary copy missing", err)
			}
			if f, err := store.GetFile(ctx, receipt.ID); err != nil || !f.PrimaryReady || !f.ReplicaReady {
				t.Fatal(f, err)
			}
			if n, _, err := store.RepairStatus(ctx, storage.Files, "local"); err != nil || n != 0 {
				t.Fatal(n, err)
			}
			if deadline, err := forms.DraftExpiry(ctx, owner.Scope(), ref); err != nil || !deadline.Equal(draft.ExpiresAt) {
				t.Fatal("repair changed the Redis deadline", deadline, err)
			}
		})
	}
}
