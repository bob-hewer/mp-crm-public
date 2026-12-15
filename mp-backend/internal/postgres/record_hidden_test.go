package postgres

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/resources"
)

func TestHiddenRecordFieldPublication(t *testing.T) {
	ctx := t.Context()
	const clientPath = "definition/objects/Client.json"
	definition := func(hidden bool) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(fmt.Sprintf(`{
			"settings":{"titleField":"caption"},
			"fields":{
				"caption":{"type":"short_text","settings":{"hidden":%[1]t}},
				"docs":{"type":"attachments","settings":{"hidden":%[1]t}},
				"stage":{"type":"enum","settings":{"options":["ready"],"hidden":%[1]t}},
				"note":{"type":"short_text","settings":{"presentation":{"detail":false}}},
				"result":{"type":"expression","settings":{"expressionTemplate":{"source":"{caption} {note}"}}}
			}
		}`, hidden))}
	}
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		clientPath: definition(false),
		"definition/objects/Invoice.json": {Data: []byte(`{
			"fields":{"client":{"type":"relation"}},
			"relations":{"client":{"targets":["Client"]}}
		}`)},
	})
	if _, err := repo.service.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	_, files, _ := mirroredUploadStore(t, repo.service, t.TempDir())
	uploads := storage.Attachments{Files: files, Claims: repo}
	stage := func() string {
		t.Helper()
		file, err := uploads.Stage(ctx, admin, storage.Target{Object: "Client", Field: "docs", Name: "note.txt"}, strings.NewReader("Document"))
		if err != nil {
			t.Fatal(err)
		}
		return file.ID
	}
	bound, staged := stage(), stage()
	client := fCreate(t, repo, admin, "Client", map[string]any{
		"name": "Sample", "caption": "Private title", "stage": "ready", "note": "Input", "docs": []any{bound},
	})
	invoice := fCreate(t, repo, admin, "Invoice", map[string]any{"name": "Bill", "clientId": client.ID})
	if invoice.Values["clientName"] != "Private title" {
		t.Fatal("expected original relation title", invoice)
	}
	publish := func(hidden bool) {
		t.Helper()
		repo.files[clientPath] = definition(hidden)
		next, err := metadata.Load(resources.Factory(), repo.files)
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.service.PublishObjectDefinitions(ctx, next, repo.catalog.Digest(), admin); err != nil {
			t.Fatal(err)
		}
		repo.catalog = next
		repo.service.PrepareRecordModel(next)
	}

	publish(true)
	schema, err := repo.RecordSchema(ctx, admin, "Client")
	if err != nil || schema.TitleField != "" || !schema.Fields["note"].Update {
		t.Fatal(schema, err)
	}
	if result, ok := schema.Fields["result"]; !ok || result.Program != nil {
		t.Fatal("expected a result without the hidden dependency in the editor", result)
	}
	row, err := repo.Get(ctx, admin, "Client", client.ID)
	if err != nil || row.Values["result"] != "Private title Input" || row.Values["note"] != "Input" {
		t.Fatal(row, err)
	}
	for _, key := range []string{"caption", "stage", "docs"} {
		if _, ok := schema.Fields[key]; ok {
			t.Fatal("hidden field in editor", key)
		}
		if _, ok := row.Values[key]; ok {
			t.Fatal("hidden field in card", key)
		}
	}
	linked, err := repo.Get(ctx, admin, "Invoice", invoice.ID)
	if err != nil || linked.Values["clientId"] != client.ID || linked.Values["clientName"] != nil {
		t.Fatal("hidden title should leave the readable link intact", linked, err)
	}
	for _, q := range []records.Query{
		{Fields: []string{"caption"}},
		{Sort: []records.QuerySort{{Field: "stage"}}},
		{FilterText: `caption = "Private title"`},
		{Search: "Private title"},
	} {
		if _, err := repo.Query(ctx, admin, "Client", q); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("query accepted a hidden field", q, err)
		}
	}
	search, err := repo.Search(ctx, admin, records.Search{Search: "Private title"})
	if err != nil || len(search.Items) != 0 {
		t.Fatal("hidden title found in search", search, err)
	}
	page, err := repo.History(ctx, admin, records.Ref{Object: "Client", ID: client.ID}, records.HistoryQuery{Field: "caption"})
	if err != nil || len(page.Items) != 0 || page.NextBefore != 0 {
		t.Fatal("hidden title in history", page, err)
	}
	stale := records.Node{Object: "Client", ID: records.NewID(), Values: map[string]any{"stage": "ready"}}
	if _, err := repo.InspectDraft(ctx, admin, stale, nil); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("draft still exposes a hidden field", err)
	}

	for _, id := range []string{bound, staged} {
		if attachment, target, err := repo.Attachment(ctx, admin, id); !errors.Is(err, records.ErrNotFound) || attachment.ID != "" || target.Field != "" {
			t.Fatalf("download through hidden field (staged=%v): %v", id == staged, err)
		}
	}

	publish(false)
	for _, id := range []string{bound, staged} {
		if _, _, err := repo.Attachment(ctx, admin, id); err != nil {
			t.Fatal("hiding a field invalidated the file", err)
		}
	}
	restored, err := repo.Get(ctx, admin, "Client", client.ID)
	if err != nil || restored.Values["caption"] != "Private title" || restored.Values["stage"] != "ready" || restored.Version != client.Version {
		t.Fatal("hiding a field changed the stored record", restored, err)
	}
}
