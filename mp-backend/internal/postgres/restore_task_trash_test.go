package postgres

import (
	"errors"
	"testing"
	"time"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func TestRestoreArchiveAfterTaskPurge(t *testing.T) {
	for _, mode := range []string{"purge", "empty"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			f := publishedFactoryFixture(t)
			queue, err := f.db.OpenJobs(ctx)
			if err != nil {
				t.Fatal(err)
			}
			type obj = map[string]any
			admin, migrated := records.NewID(), records.NewID()
			archive := migrationArchive(t, obj{
				"access": obj{},
				"records:User": obj{admin: obj{
					"identity":  obj{"id": admin},
					"values":    obj{"record_id": admin, "accountType": "human", "displayName": "Owner", "isSystemAdministrator": true},
					"relations": obj{},
				}},
				"records:Task": obj{migrated: obj{
					"identity":  obj{"id": migrated, "version": 1, "created_by_user_id": admin},
					"values":    obj{"record_id": migrated, "name": "Imported task"},
					"relations": obj{},
				}},
			})
			process := func(digest string) (transfer.Review, error) {
				return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
			}
			checkIdentities := func(want int) {
				t.Helper()
				var count int
				if err := f.db.sessionPool.QueryRow(ctx, "SELECT count(*) FROM "+accountIdentities).Scan(&count); err != nil || count != want {
					t.Fatalf("record identities = %d, want %d: %v", count, want, err)
				}
			}
			checkIdentities(3)
			task := fCreate(t, f.repo, f.actor, "Task", obj{"name": "Try the task list", "status": "open"})
			checkIdentities(4)
			if err := f.repo.Delete(ctx, f.actor, "Task", task.ID, task.Version); err != nil {
				t.Fatal(err)
			}
			checkIdentities(4)
			if _, err := process(""); !errors.Is(err, records.ErrConflict) || !errors.Is(err, transfer.ErrRestoreTaskTrash) {
				t.Fatal("a task in the trash must block full restore", err)
			}
			trash, err := f.repo.ListTrash(ctx, f.actor, "Task", records.ListOptions{Limit: 10})
			if err != nil || len(trash) != 1 || trash[0].ID != task.ID {
				t.Fatal("task missing from trash", trash, err)
			}
			if mode == "purge" {
				if err := f.repo.Purge(ctx, f.actor, "Task", task.ID, trash[0].Version); err != nil {
					t.Fatal(err)
				}
			} else {
				result, err := f.repo.EmptyTrash(ctx, f.actor, "Task")
				if err != nil || result.State != "queued" || result.Action != "purge" || result.Total != 1 {
					t.Fatal("empty task trash", result, err)
				}
				checkIdentities(4)
				job, err := queue.Claim(ctx, []string{BatchJobKind}, time.Minute)
				if err != nil || job.ID != result.JobID {
					t.Fatal(err)
				}
				step, err := f.repo.RunRecordBatch(ctx, job)
				if err != nil || !step.Done || step.Processed != 1 {
					t.Fatal("task purge job", step, err)
				}
			}
			checkIdentities(3)
			preview, err := process("")
			if err != nil || preview.Digest == "" {
				t.Fatal("restore preview", err)
			}
			checkIdentities(3)
			if _, err := process(preview.Digest); err != nil {
				t.Fatal("restore apply", err)
			}
			checkIdentities(4)
			if row, err := f.repo.Get(ctx, f.actor, "Task", migrated); err != nil || row.Values["name"] != "Imported task" {
				t.Fatal("restored task", row, err)
			}
		})
	}
}
