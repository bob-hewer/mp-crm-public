package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
)

type placementAfterWrite struct {
	*storage.Service
	after func() error
}

func (f placementAfterWrite) CopyPlacement(ctx context.Context, file storage.File, next string) error {
	if err := f.Service.CopyPlacement(ctx, file, next); err != nil {
		return err
	}
	return f.after()
}

func schedulePlacement(t *testing.T, queue *JobRepository, repo *RecordRepository) {
	ctx := t.Context()
	t.Helper()
	if _, err := repo.pool.Exec(ctx, `UPDATE mpcrm_jobs.schedules SET next_run=now()-interval '1 minute' WHERE id=$1`, placementSchedule); err != nil {
		t.Fatal(err)
	}
	if err := queue.Tick(ctx); err != nil {
		t.Fatal(err)
	}
}
func runPlacement(t *testing.T, queue *JobRepository, repo *RecordRepository, files *storage.Service) {
	ctx := t.Context()
	t.Helper()
	schedulePlacement(t, queue, repo)
	for range 16 {
		j, err := queue.Claim(ctx, []string{AttachmentPlacementKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		step, err := repo.PlaceAttachments(files)(ctx, j)
		if err != nil {
			t.Fatal(err)
		}
		if !step.Committed {
			if err := queue.Finish(ctx, j, step); err != nil {
				t.Fatal(err)
			}
		}
		if step.Done {
			return
		}
	}
	t.Fatal("placement did not finish")
}

func TestAttachmentPlacement(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Order.json": {Data: []byte(`{"settings":{"label":"Заказы"},"fields":{"files":{"type":"attachments","settings":{"label":"Договоры"}}}}`)}})
	db := &Service{sessionPool: pool}
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := queue.EnsureAttachmentPlacement(ctx); err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	store, files, _ := mirroredUploadStore(t, db, root)
	uploads := storage.Attachments{Files: files, Claims: repo}
	v, err := uploads.Stage(ctx, p, storage.Target{Object: "Order", Field: "files", Name: "Акт.pdf"}, strings.NewReader("invoice"))
	if err != nil {
		t.Fatal(err)
	}
	check := func(expected, previous string) {
		t.Helper()
		f, body, err := files.Download(ctx, storage.Files, v.ID)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(body)
		body.Close()
		if err != nil || string(data) != "invoice" || f.BlobKey != expected {
			t.Fatal(f, err)
		}
		for _, dir := range []string{"", "mirror"} {
			data, err := os.ReadFile(filepath.Join(root, dir, expected))
			if err != nil || string(data) != "invoice" {
				t.Fatal(dir, err)
			}
			if previous != "" {
				if _, err := os.Stat(filepath.Join(root, dir, previous)); !os.IsNotExist(err) {
					t.Fatal("old copy retained", dir, previous, err)
				}
			}
		}
	}
	interrupt := func(want string) jobs.Job {
		t.Helper()
		schedulePlacement(t, queue, repo)
		j, err := queue.Claim(ctx, []string{AttachmentPlacementKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := repo.PlaceAttachments(placementAfterWrite{files, func() error { return storage.ErrUnavailable }})(ctx, j); !errors.Is(err, storage.ErrUnavailable) {
			t.Fatal(err)
		}
		var alternate string
		var delayed bool
		if err := pool.QueryRow(ctx, "SELECT alternate_key,move_token IS NULL AND placement_due>now() FROM "+recordUploads+" WHERE id=$1", v.ID).Scan(&alternate, &delayed); err != nil || !delayed || alternate != want {
			t.Fatal(err, alternate, delayed)
		}
		return j
	}
	staged := "files/_staged/" + v.ID
	runPlacement(t, queue, repo, files)
	check(staged, "")
	row := fCreate(t, repo, p, "Order", map[string]any{"name": "Новый", "files": []any{v.ID}})
	key := func(title string) string {
		return "files/Заказы/" + title + " - " + row.ID + "/Вложения/Договоры/Акт - " + v.ID + ".pdf"
	}
	attempt := interrupt(key("Новый"))
	check(staged, "")
	// The new copies were verified, but a reader has since reported the
	// original missing. Its repair must not strand the verified placement.
	if _, err = store.MarkMissing(ctx, v.ID, "local", staged); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, "UPDATE "+recordUploads+" SET placement_due=now() WHERE id=$1", v.ID); err != nil {
		t.Fatal(err)
	}
	if step, err := repo.PlaceAttachments(files)(ctx, attempt); err != nil || !step.Committed {
		t.Fatal(step, err)
	}
	if pending, _, err := store.RepairStatus(ctx, storage.Files, "local"); err != nil || pending != 0 {
		t.Fatal(pending, err)
	}
	// Simulate provider data loss between switching keys and retirement.
	for _, dir := range []string{"", "mirror"} {
		if err := os.Remove(filepath.Join(root, dir, key("Новый"))); err != nil {
			t.Fatal(err)
		}
	}
	runPlacement(t, queue, repo, files)
	check(key("Новый"), staged)
	update := func(values map[string]any) {
		t.Helper()
		next, err := repo.Update(ctx, p, "Order", row.ID, records.Change{Version: row.Version, Values: values})
		if err != nil {
			t.Fatal(err)
		}
		row = next
	}
	// A second rename can commit during provider I/O. The intermediate
	// destination must be retired without becoming the live key.
	update(map[string]any{"name": "Черновой заголовок"})
	schedulePlacement(t, queue, repo)
	moving, err := queue.Claim(ctx, []string{AttachmentPlacementKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	rename := placementAfterWrite{files, func() error {
		update(map[string]any{"name": "Готов"})
		return nil
	}}
	if step, err := repo.PlaceAttachments(rename)(ctx, moving); err != nil || !step.Committed {
		t.Fatal(step, err)
	}
	check(key("Новый"), "")
	runPlacement(t, queue, repo, files)
	check(key("Готов"), key("Новый"))
	check(key("Готов"), key("Черновой заголовок"))
	update(map[string]any{"name": "Приостановлен"})
	failed := interrupt(key("Приостановлен"))
	if err := queue.Fail(ctx, failed, time.Minute, false, jobs.Failure{Code: jobs.FailureHandler}); err != nil {
		t.Fatal(err)
	}
	update(map[string]any{"files": []any{}})
	if err := queue.EnsureUploadCleanup(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_jobs.schedules SET next_run=now()-interval '1 minute' WHERE id=$1`, uploadCleanupSchedule); err != nil {
		t.Fatal(err)
	}
	if err := queue.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	j, err := queue.Claim(ctx, []string{UploadCleanupKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.UploadCleanup(files)(ctx, j); err != nil {
		t.Fatal(err)
	}
	if _, err := store.GetFile(ctx, v.ID); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("retained receipt", err)
	}
	for _, dir := range []string{"", "mirror"} {
		if _, err := os.Stat(filepath.Join(root, dir, key("Готов"))); !os.IsNotExist(err) {
			t.Fatal("orphaned blob", err)
		}
		if _, err := os.Stat(filepath.Join(root, dir, key("Приостановлен"))); !os.IsNotExist(err) {
			t.Fatal("orphaned alternate blob", err)
		}
	}
}

func TestAttachmentPlacementSingleDestinationRecovery(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Order.json": {Data: []byte(`{"fields":{"picture":{"type":"image","settings":{"mode":"cover"}}}}`)}})
	db := &Service{sessionPool: pool}
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := queue.EnsureAttachmentPlacement(ctx); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	store, files, _ := mirroredUploadStore(t, db, root)
	if err := store.SetAssignment(ctx, storage.Assignment{Purpose: storage.Files, PrimaryID: "local"}); err != nil {
		t.Fatal(err)
	}
	uploads := storage.Attachments{Files: files, Claims: repo}
	var src bytes.Buffer
	if err := png.Encode(&src, image.NewRGBA(image.Rect(0, 0, 180, 90))); err != nil {
		t.Fatal(err)
	}
	v, err := uploads.Stage(ctx, p, storage.Target{Object: "Order", Field: "picture", Name: "Фото.png"}, &src)
	if err != nil {
		t.Fatal(err)
	}
	var value map[string]any
	raw, err := json.Marshal(v.Value)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &value); err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, repo, p, "Order", map[string]any{"name": "Новый", "picture": value})
	runPlacement(t, queue, repo, files)
	parent := filepath.Join(root, "files", "Order")
	before := filepath.Join(parent, "Новый - "+row.ID)
	after := filepath.Join(parent, "Изменено вручную - "+row.ID)
	if err := os.Rename(before, after); err != nil {
		t.Fatal(err)
	}
	for id, base := range map[string]string{v.ID: "Фото", v.Value.Image.Small.ID: "128", v.Value.Image.Preview.ID: "512"} {
		file := filepath.Join("Изображение", base+" - "+id+".png")
		want, err := os.ReadFile(filepath.Join(after, file))
		if err != nil {
			t.Fatal(err)
		}
		if _, body, err := files.Download(ctx, storage.Files, id); !errors.Is(err, storage.ErrUnavailable) || body != nil {
			t.Fatal(body, err)
		}
		job, err := queue.Claim(ctx, []string{storage.RepairKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if step, err := repo.FileRepair(files)(ctx, job); err != nil || !step.Committed {
			t.Fatal(step, err)
		}
		for _, dir := range []string{before, after} {
			if data, err := os.ReadFile(filepath.Join(dir, file)); err != nil || !bytes.Equal(data, want) {
				t.Fatal(dir, file, err)
			}
		}
	}
}
