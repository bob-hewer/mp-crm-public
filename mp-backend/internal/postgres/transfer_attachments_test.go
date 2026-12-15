package postgres

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/transfer"
)

func TestLegacyAttachmentRestore(t *testing.T) {
	ctx := t.Context()
	f := publishedFactoryFixture(t)
	queue, err := f.db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = queue.EnsureUploadCleanup(ctx); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	_, files, _ := mirroredUploadStore(t, f.db, root)
	f.db.SetRestoreFiles(files)
	type obj = map[string]any
	admin, record, comment, reply := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	first, second, posted := records.NewID(), records.NewID(), records.NewID()
	row := func(id string, values obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "version": 1}, "values": values, "relations": obj{}}
	}
	collaboration := obj{
		"mp_record_comment/1": obj{"id": comment, "record_id": record, "object_id": "Note", "author_id": admin, "created_at": "2026-01-03T00:00:00Z",
			"body": obj{"type": "doc", "content": []obj{{"type": "paragraph"}}}, "attachments": []string{posted}},
		"mp_record_comment/2": obj{"id": reply, "reply_to": comment, "record_id": record, "object_id": "Note", "author_id": admin, "created_at": "2026-01-04T00:00:00Z",
			"body": obj{"type": "doc", "content": []obj{{"type": "paragraph", "content": []obj{{"type": "text", "text": "Follow up"}}}}}, "attachments": []string{}},
	}
	for id, data := range map[string]string{first: "first", second: "second", posted: "posted"} {
		item := obj{"id": id, "object_id": "Note", "record_id": record, "author_id": admin, "filename": data + ".txt", "checksum": fmt.Sprintf("%x", sha256.Sum256([]byte(data))),
			"size": len(data), "content": base64.StdEncoding.EncodeToString([]byte(data))}
		if id != posted {
			item["field_key"] = "files"
		}
		collaboration["mp_attachment/[\""+id+"\"]"] = item
	}
	sections := obj{
		"access":        obj{},
		"entity:Note":   obj{"key": "Note", "titleField": "name", "formatVersion": 2, "fields": obj{"name": obj{"type": "short_text"}, "files": obj{"type": "attachments"}}},
		"records:Note":  obj{record: row(record, obj{"name": "Sample", "files": []string{second, first}})},
		"records:User":  obj{admin: row(admin, obj{"isSystemAdministrator": true, "username": "oldadmin", "displayName": "Owner"})},
		"collaboration": collaboration,
	}
	archive := migrationArchive(t, sections)
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || len(preview.Warnings) > 0 {
		t.Fatal(err, records.ValidationIssues(err), preview.Warnings)
	}
	pool := f.db.sessionPool
	noUploads := func() {
		t.Helper()
		var count int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM `+recordUploads).Scan(&count); err != nil || count != 0 || f.catalog.Snapshot().Digest() != f.base {
			t.Fatal("registration or publication leaked", count, err)
		}
		for _, dir := range []string{"", "mirror"} {
			if entries, err := os.ReadDir(filepath.Join(root, dir, "files", "_staged")); len(entries) > 0 || err != nil && !os.IsNotExist(err) {
				t.Fatal("staged copies leaked", entries, err)
			}
		}
	}
	noUploads()
	f.db.SetRestoreFiles(files.WithUploadLimit(2))
	if _, err = process(preview.Digest); err == nil {
		t.Fatal("upload exceeding the installation limit was accepted")
	}
	noUploads()
	f.db.SetRestoreFiles(files)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	// Force publication failure after the provider and file store succeeded.
	exec("ALTER TABLE " + recordUploads + " ADD CONSTRAINT fail_binding CHECK(bound_to IS NULL)")
	if _, err = process(preview.Digest); err == nil {
		t.Fatal("failed binding published")
	}
	exec("ALTER TABLE " + recordUploads + " DROP CONSTRAINT fail_binding")
	var count int
	if e := pool.QueryRow(ctx, "SELECT count(*) FROM "+recordUploads+" WHERE NOT ready AND bound_to IS NULL AND expires_at<=now()").Scan(&count); e != nil || count != 3 {
		t.Fatal("pending cleanup", count, e, err)
	}
	exec("UPDATE mpcrm_jobs.schedules SET next_run=now()-interval '1 minute' WHERE id=$1", uploadCleanupSchedule)
	if err = queue.Tick(ctx); err != nil {
		t.Fatal(err)
	}
	for range count {
		job, err := queue.Claim(ctx, []string{UploadCleanupKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		step, err := f.repo.UploadCleanup(files)(ctx, job)
		if err != nil || step.Processed != 1 || !step.Committed {
			t.Fatal(step, err)
		}
	}
	noUploads()
	if _, err = process(preview.Digest); err != nil {
		t.Fatal(err, records.ValidationIssues(err))
	}
	f.launch(t)
	note, err := f.repo.Get(ctx, f.actor, "Note", record)
	if err != nil {
		t.Fatal(err)
	}
	ids, ok := note.Values["files"].([]any)
	if !ok || len(ids) != 2 {
		t.Fatal(note.Values)
	}
	check := func(value any, field, name string) {
		t.Helper()
		id, ok := value.(string)
		if !ok || id == first || id == second || id == posted {
			t.Fatal("old ID exposed", value)
		}
		res, target, err := f.repo.Attachment(ctx, f.actor, id)
		if err != nil || target.Object != "Note" || target.RecordID != record || target.Field != field || res.Name != name+".txt" || res.ExpiresAt != nil {
			t.Fatal(err, res, target)
		}
		meta, r, err := files.Download(ctx, storage.Files, id)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		body, err := io.ReadAll(r)
		if err != nil || !meta.PrimaryReady || !meta.ReplicaReady || string(body) != name {
			t.Fatal("download", meta, err)
		}
	}
	check(ids[0], "files", "second")
	check(ids[1], "files", "first")
	page, err := f.repo.Comments(ctx, f.actor, records.Ref{Object: "Note", ID: record}, "", 10)
	if err != nil || len(page.Items) != 2 || page.Items[0].ReplyTo != comment || page.Items[1].Text != "" || len(page.Items[1].Attachments) != 1 {
		t.Fatal(page, err)
	}
	check(page.Items[1].Attachments[0], storage.CommentField, "posted")
}

func TestLegacyImageRestore(t *testing.T) {
	for _, occupied := range []bool{false, true} {
		t.Run(fmt.Sprintf("existingAvatar=%v", occupied), func(t *testing.T) {
			ctx := t.Context()
			f := publishedFactoryFixture(t)
			if _, err := f.db.OpenJobs(ctx); err != nil {
				t.Fatal(err)
			}
			_, files, _ := mirroredUploadStore(t, f.db, t.TempDir())
			f.db.SetRestoreFiles(files)
			raster := func(w, h int) []byte {
				var buf bytes.Buffer
				if err := png.Encode(&buf, image.NewNRGBA(image.Rect(0, 0, w, h))); err != nil {
					t.Fatal(err)
				}
				return buf.Bytes()
			}
			data, thumb := raster(800, 480), raster(2, 2)
			existing := ""
			if occupied {
				target := storage.Target{Object: "User", Field: storage.AvatarField, RecordID: f.actor.SubjectID, Name: "current.png"}
				up, err := (storage.Attachments{Files: files, Claims: f.repo}).Stage(ctx, f.actor, target, bytes.NewReader(thumb))
				if err != nil {
					t.Fatal(err)
				}
				if err = f.repo.SetAvatar(ctx, f.actor, up.Value); err != nil {
					t.Fatal(err)
				}
				existing = up.ID
			}
			type obj = map[string]any
			admin, record := records.NewID(), records.NewID()
			collaboration := obj{}
			picture := func(object, id string) obj {
				file := func(content []byte) string {
					key := records.NewID()
					collaboration["mp_attachment/[\""+key+"\"]"] = obj{"id": key, "object_id": object, "record_id": id, "author_id": admin, "field_key": "recordImage",
						"filename": "image.png", "size": len(content), "content": base64.StdEncoding.EncodeToString(content), "checksum": fmt.Sprintf("%x", sha256.Sum256(content))}
					return key
				}
				return obj{"original": file(data), "variants": obj{"64": file(thumb), "128": file(thumb), "256": file(thumb), "1024": file(thumb)}, "crop": obj{"x": 0.25, "y": 0.125, "size": 0.375}}
			}
			recordImage := picture("Note", record)
			sections := obj{
				"access": obj{}, "collaboration": collaboration,
				"entity:Note":  obj{"key": "Note", "titleField": "name", "formatVersion": 2, "fields": obj{"name": obj{"type": "short_text"}, "recordImage": obj{"type": "image", "config": obj{"mode": "cover"}}}},
				"records:Note": obj{record: obj{"identity": obj{"id": record}, "relations": obj{}, "values": obj{"record_id": record, "name": "Sample", "recordImage": recordImage}}},
				"records:User": obj{admin: obj{"identity": obj{"id": admin}, "relations": obj{}, "values": obj{"isSystemAdministrator": true, "record_id": admin, "username": "oldadmin", "recordImage": picture("User", admin)}}},
			}
			process := func(a *transfer.Archive, digest string) (transfer.Review, error) {
				return a.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
			}
			crop := recordImage["crop"].(obj)
			crop["y"] = 0.5
			if _, err := process(migrationArchive(t, sections), ""); err == nil {
				t.Fatal("crop outside original accepted")
			}
			crop["y"] = 0.125
			a := migrationArchive(t, sections)
			preview, err := process(a, "")
			if err != nil || slices.Contains(preview.Warnings, "legacy_attachment") != occupied {
				t.Fatal(err, records.ValidationIssues(err), preview.Warnings)
			}
			if _, err = process(a, preview.Digest); err != nil {
				t.Fatal(err, records.ValidationIssues(err))
			}
			note, err := f.repo.Get(ctx, f.actor, "Note", record)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(note.Values["recordImage"])
			if err != nil {
				t.Fatal(err)
			}
			var value storage.ImageValue
			if err = json.Unmarshal(raw, &value); err != nil || value.ID == recordImage["original"] || value.Image.Crop != (storage.ImageCrop{X: 200, Y: 100, Width: 300, Height: 300}) {
				t.Fatal(value, err)
			}
			check := func(id string, width int) {
				t.Helper()
				if _, _, err := f.repo.Attachment(ctx, f.actor, id); err != nil {
					t.Fatal(err)
				}
				_, body, err := files.Download(ctx, storage.Files, id)
				if err != nil {
					t.Fatal(err)
				}
				defer body.Close()
				cfg, err := png.DecodeConfig(body)
				if err != nil || cfg.Width != width {
					t.Fatal(cfg, err)
				}
			}
			check(value.ID, 800)
			check(value.Image.Small.ID, 128)
			check(value.Image.Preview.ID, 300)
			avatar, err := f.repo.Avatar(ctx, f.actor, f.actor.SubjectID)
			if err != nil || avatar == nil || occupied && avatar.ID != existing || !occupied && avatar.Image.Crop != value.Image.Crop {
				t.Fatal(avatar, err)
			}
		})
	}
}
