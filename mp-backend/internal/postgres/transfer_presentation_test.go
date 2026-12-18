package postgres

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func TestLegacyPresentation(t *testing.T) {
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"}}}`)}})
	ctx := t.Context()
	record := fCreate(t, repo, admin, "Batch", map[string]any{"name": "Sample"})
	task := fCreate(t, repo, admin, "Task", map[string]any{"name": "Prepare", "status": "open"})
	view, originalAdmin := records.NewID(), records.NewID()
	sections := map[string][]byte{
		"layout:Batch:create": []byte(`{"entity":"Batch","kind":"create","formatVersion":2,"blocks":[{"rows":[{"columns":[{"fields":["name"]}]}]}]}`),
		"navigation":          []byte(`[{"id":"batch","kind":"object","objectKey":"Batch"}]`),
		"preferences": []byte(`{
 "mp_user_preference/1":{"user_id":"` + admin.SubjectID + `","values_json":"{\"timeZone\":\"Europe/Moscow\"}"},
 "mp_record_favorite/1":{"recipient":"` + admin.SubjectID + `","record_id":"` + record.ID + `","object_id":"Batch"},
 "mp_filter_preset/1":{"owner_id":"` + admin.SubjectID + `","id":"` + view + `","name":"Recent","object_id":"Batch","conditions":"[{\"field\":\"name\",\"op\":\"eq\",\"value\":\"Sample\"},{\"field\":\"$createdBy\",\"op\":\"eq\",\"value\":\"` + originalAdmin + `\"}]"},
 "mp_filter_favorite/1":{"user_id":"` + admin.SubjectID + `","preset_id":"` + view + `"},
 "mp_user_notification/1":{"id":"` + records.NewID() + `","created_at":"2020-05-01T10:00:00Z","kind":"record_feed","recipient":"` + admin.SubjectID + `","payload":{"recordId":"` + record.ID + `","objectKey":"Batch"}},
 "mp_task_workspace_order/1":{"task_id":"` + task.ID + `","rank":9000000000}
 }`),
	}
	plan := transfer.RestorePlan{Sections: sections}
	apply := func() error {
		return repo.RecordRepository.run(ctx, admin, func(tx *recordTx) error {
			presentation, err := plan.ConvertPresentation(tx.cat)
			if err != nil {
				return err
			}
			if len(presentation.Views) != 1 {
				t.Fatal("filter preset was lost", presentation.Warnings)
			}
			return tx.restorePresentation(presentation)
		})
	}
	// A stale literal must fail the same per-reader visibility check as a
	// regular saved view. Neither the view nor its star may survive rollback.
	var field *records.FieldError
	if err := apply(); !errors.As(err, &field) || field.Code != "legacy_preference" {
		t.Fatal("missing user reference accepted", err)
	}
	plan.Identities = map[string]string{originalAdmin: admin.SubjectID}
	if err := apply(); err != nil {
		t.Fatal(err)
	}
	starred, err := repo.Favorites(ctx, admin, "", 10)
	if err != nil || len(starred.Items) != 1 {
		t.Fatal(err, starred)
	}
	notices, err := repo.Notifications(ctx, admin, "", "", 10)
	if err != nil || notices.Unread != 1 || len(notices.Items) != 1 {
		t.Fatal(err, notices)
	}
	views, err := repo.Views(ctx, admin, "Batch")
	if err != nil || len(views.Items) != 1 || len(views.Preferences.Favorites) != 1 || views.Preferences.Favorites[0] != view ||
		!views.Items[0].SmartFilter || views.Items[0].ReplaceFilter ||
		!strings.Contains(string(views.Items[0].Filter), admin.SubjectID) || strings.Contains(string(views.Items[0].Filter), originalAdmin) {
		t.Fatal(err, views)
	}
	var position int
	if err := pool.QueryRow(ctx, "SELECT "+attr("position")+" FROM "+objectTable("Task")+" WHERE id=$1", task.ID).Scan(&position); err != nil || position != 1 {
		t.Fatal(position, err)
	}
	status, body, _ := editorRequest(t, repo.RecordRepository, admin, "GET", "/records/Batch/layouts/create", "", "")
	if status != 200 || !strings.Contains(body, `"fields":[]`) || !strings.Contains(body, `"rows":[]`) {
		t.Fatal(status, body)
	}
	for user, want := range map[string]string{"": "navigation", admin.SubjectID: "timeZone"} {
		var settings preferences.Values
		var ok bool
		err := pool.QueryRow(ctx, `SELECT settings, digest=sha256(convert_to(settings::text,'UTF8')) FROM `+preferenceStore+` WHERE section='workspace' AND user_id IS NOT DISTINCT FROM nullif($1,'')::uuid`, user).Scan(&settings, &ok)
		if err != nil || !ok || !json.Valid(settings[want]) {
			t.Fatal(user, settings, ok, err)
		}
	}
	if err := apply(); !errors.Is(err, records.ErrConflict) {
		t.Fatal("did not preserve installed layout", err)
	}
}
