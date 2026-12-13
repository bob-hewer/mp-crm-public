package postgres

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/resources"
)

func TestAttachmentPlacementPublication(t *testing.T) {
	ctx := t.Context()
	definition := func(objectLabel, fieldLabel string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(fmt.Sprintf(`{"settings":{"label":%q},"fields":{"docs":{"type":"attachments","settings":{"label":%q}}}}`, objectLabel, fieldLabel))}
	}
	const order = "definition/objects/Order.json"
	repo, pool, p := aclRecordFixture(t, fstest.MapFS{
		order:                          definition("Заказы", "Документы"),
		"definition/objects/Note.json": definition("Заметки", "Документы"),
	})
	queue, err := repo.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := queue.EnsureAttachmentPlacement(ctx); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	store, files, _ := mirroredUploadStore(t, repo.service, root)
	uploads := storage.Attachments{Files: files, Claims: repo}
	create := func(object string) (string, string) {
		t.Helper()
		v, err := uploads.Stage(ctx, p, storage.Target{Object: object, Field: "docs", Name: "акт.pdf"}, strings.NewReader(object))
		if err != nil {
			t.Fatal(err)
		}
		row := fCreate(t, repo, p, object, map[string]any{"name": "Альфа", "docs": []any{v.ID}})
		return row.ID, v.ID
	}
	recordID, fileID := create("Order")
	_, noteFile := create("Note")
	pending := func(want bool) {
		t.Helper()
		for id, due := range map[string]bool{fileID: want, noteFile: false} {
			var scheduled bool
			if err := pool.QueryRow(ctx, "SELECT placement_due IS NOT NULL FROM "+recordUploads+" WHERE id=$1", id).Scan(&scheduled); err != nil || scheduled != due {
				t.Fatalf("upload %s scheduled %t, want %t, error %v", id, scheduled, due, err)
			}
		}
	}
	publish := func(objectLabel, fieldLabel string) {
		t.Helper()
		repo.files[order] = definition(objectLabel, fieldLabel)
		next, err := metadata.Load(resources.Factory(), repo.files)
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.service.PublishObjectDefinitions(ctx, next, repo.catalog.Digest(), p); err != nil {
			t.Fatal(err)
		}
		repo.catalog = next
		repo.service.PrepareRecordModel(next)
		pending(true)
	}
	previous := "files/_staged/" + fileID
	check := func(objectLabel, fieldLabel string) {
		t.Helper()
		runPlacement(t, queue, repo.RecordRepository, files)
		pending(false)
		key := "files/" + objectLabel + "/Альфа - " + recordID + "/Вложения/" + fieldLabel + "/акт - " + fileID + ".pdf"
		f, err := store.GetFile(ctx, fileID)
		if err != nil || f.BlobKey != key {
			t.Fatal("unexpected file location", f.BlobKey, err)
		}
		attachment, target, err := repo.Attachment(ctx, p, fileID)
		if err != nil || attachment.ID != fileID || target.Object != "Order" || target.RecordID != recordID || target.Field != "docs" {
			t.Fatal("publication changed the attachment binding", target, err)
		}
		for _, dir := range []string{"", "mirror"} {
			data, err := os.ReadFile(filepath.Join(root, dir, key))
			if err != nil || string(data) != "Order" {
				t.Fatal("missing copy", dir, key, err)
			}
			if _, err := os.Stat(filepath.Join(root, dir, previous)); !os.IsNotExist(err) {
				t.Fatal("old copy retained", dir, previous, err)
			}
		}
		previous = key
	}
	check("Заказы", "Документы")
	publish("Заявки", "Документы")
	check("Заявки", "Документы")
	publish("Заявки", "Договоры")
	check("Заявки", "Договоры")

	before := repo.catalog.Digest()
	if err := repo.publishACL(ctx, p, "Order", records.ObjectACL{OwnerField: "createdBy", Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	if repo.catalog.Digest() == before {
		t.Fatal("ACL publication did not change the catalog")
	}
	pending(false)
}
