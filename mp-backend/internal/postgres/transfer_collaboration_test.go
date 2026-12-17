package postgres

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/utils/jsonutil"
	"mpcrm/resources"
)

func TestTransferTaskDescriptionHistory(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	tx := &recordTx{recordModel: newRecordModel(catalog)}
	plan := &transfer.RestorePlan{}
	for field, typ := range map[string]string{"descriptionMarkdown": "short_text", "description": "long_text"} {
		change := map[string]any{"fieldType": typ, "before": "old\ntext", "after": "# new"}
		if !adaptArchivedField(plan, "Task", field, "rich_text", change) {
			t.Fatalf("rejected %s", field)
		}
		for side, want := range map[string]string{"before": "old\ntext", "after": "# new"} {
			var values historyValues
			if !tx.archivedHistoryValue(plan, "Task", "description", change[side], &values) {
				t.Fatalf("invalid history for %s %s", field, side)
			}
			value, err := jsonutil.ParseObject(values.Columns["description"])
			if err != nil {
				t.Fatal(err)
			}
			doc, err := document.Parse(value)
			if err != nil || doc.Text() != want {
				t.Fatalf("%s %s: %v, %q", field, side, err, doc.Text())
			}
		}
		if adaptArchivedField(plan, "Task", field, "rich_text", map[string]any{"fieldType": typ, "after": false}) {
			t.Fatalf("accepted non-text %s", field)
		}
	}
}

func TestTransferCollaboration(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"author":{"type":"relation"},"cost":{"type":"decimal"}},"relations":{"author":{"targets":["User"]}}}`)}})
	note := fCreate(t, repo, p, "Note", map[string]any{"name": "Today"})
	ref := records.Ref{Object: "Note", ID: note.ID}
	old, root, reply := records.NewID(), records.NewID(), records.NewID()
	plan := &transfer.RestorePlan{Identities: map[string]string{old: p.SubjectID}, Sections: map[string][]byte{
		"settings": []byte(`{"mp_phone_defaults/[1]":{"singleton":1,"default_country":"RU","display_format":"spaced"},"mp_field_retirement/[1]":{"pending":true}}`),
		"collaboration": []byte(fmt.Sprintf(`{
  "mp_record_comment/[\"%[4]s\"]":{"id":"%[4]s","record_id":"%[1]s","author_id":"%[2]s","object_id":"Note","created_at":"2026-01-02T03:04:05.001+03:00","body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"mention","attrs":{"id":"%[3]s","label":"previous name"}},{"type":"text","text":" First"}]}]},"attachments":[]},
  "mp_record_comment/[\"%[5]s\"]":{"id":"%[5]s","record_id":"%[1]s","author_id":"%[2]s","object_id":"Note","created_at":"2026-01-03T00:00:00Z","reply_to":"%[4]s","body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Last"}]}]},"attachments":[]},
  "mp_record_feed/[9]":{"sequence":9,"event_type":"record.create","record_id":"%[1]s","author_id":"%[2]s","object_id":"Note","created_at":"2025-01-01T00:00:00Z","changes":{"name":{"fieldId":"Note.name","fieldType":"short_text","before":null,"beforePresent":false,"after":"Yesterday"}}},
  "mp_record_feed/[10]":{"sequence":10,"event_type":"record.update","record_id":"%[1]s","author_id":"%[2]s","object_id":"Note","created_at":"2025-01-02T00:00:00Z","changes":{
   "name":{"fieldId":"Note.name","fieldType":"short_text","before":"Yesterday","after":"Today"},
   "author":{"fieldId":"Note.author","fieldType":"relation","before":null,"after":{"objectKey":"User","id":"%[3]s"}},
   "cost":{"fieldId":"Note.cost","fieldType":"decimal","before":null,"after":123456789012345.6789}}},
  "mp_record_feed/[11]":{"sequence":11,"event_type":"record.update","record_id":"%[1]s","author_id":"%[2]s","object_id":"Note","created_at":"2025-01-03T00:00:00Z","changes":{"name":{"fieldId":"retired:obsolete","fieldType":"short_text","before":null,"after":"hidden"}}}
 }`, note.ID, p.SubjectID, old, root, reply)),
	}}
	if err := repo.run(ctx, p, func(tx *recordTx) error { return tx.restoreCollaboration(plan) }); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(plan.Warnings, []string{"legacy_setting", "legacy_history_retired"}) {
		t.Fatal(plan.Warnings)
	}
	page, err := repo.Comments(ctx, p, ref, "", 10)
	if err != nil || len(page.Items) != 2 {
		t.Fatal(page, err)
	}
	if page.Items[0].ReplyTo != root || page.Items[0].ID != reply || page.Items[1].AuthorID != p.SubjectID ||
		page.Items[1].Text != "First" || !slices.Equal(page.Items[1].Mentions, []string{p.SubjectID}) || page.Items[1].CreatedAt.UTC().Hour() != 0 {
		t.Fatal("reply or mention lost", page)
	}
	if token, _, err := repo.CollaborationCursors(ctx, p, ref); err != nil || token != reply {
		t.Fatal(token, err)
	}
	if inbox, err := repo.Notifications(ctx, p, "", "", 10); err != nil || len(inbox.Items) != 0 {
		t.Fatal("replayed notification", inbox, err)
	}
	h, err := repo.History(ctx, p, ref, records.HistoryQuery{})
	if err != nil || len(h.Items) != 3 {
		t.Fatal(h, err)
	}
	latest, first := h.Items[0], h.Items[1]
	if first.Action != "create" || first.After["name"] != "Yesterday" || latest.Action != "update" || latest.At.Year() != 2025 ||
		latest.ActorID != p.SubjectID || latest.Before["name"] != "Yesterday" || latest.After["name"] != "Today" ||
		latest.After["cost"] != "123456789012345.6789" || latest.After["authorId"] != p.SubjectID {
		t.Fatalf("history: %+v", h)
	}
	var settings map[string]string
	if err := pool.QueryRow(ctx, `SELECT settings FROM `+preferenceStore+` WHERE section=$1 AND user_id IS NULL`, preferences.Workspace).Scan(&settings); err != nil || settings["defaultCountry"] != "RU" || settings["displayFormat"] != "spaced" {
		t.Fatal(settings, err)
	}
}

func TestTransferCollaborationContactUpgrade(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Contact.json": {Data: []byte(`{"fields":{
		"name":{"type":"short_text"},"email":{"type":"email"},"phone":{"type":"phone"},
		"phones":{"type":"multi_phone"},"emails":{"type":"multi_email"},"alias":{"type":"email"}
	}}`)}})
	contact := fCreate(t, repo, p, "Contact", map[string]any{"name": "Example"})
	ref := records.Ref{Object: "Contact", ID: contact.ID}
	plan := &transfer.RestorePlan{Sections: map[string][]byte{"collaboration": []byte(fmt.Sprintf(`{
		"mp_record_feed/1":{"sequence":1,"event_type":"record.update","record_id":"%[1]s","author_id":"%[2]s","object_id":"Contact",
		 "created_at":"2025-01-03T00:00:00Z","changes":{
		   "email":{"fieldId":"Contact.email","fieldType":"short_text","before":null,"after":"sample@example.com"},
		   "phone":{"fieldId":"Contact.phone","fieldType":"long_text","before":"+1 202 555 0111","after":null},
		   "phones":{"fieldId":"Contact.phones","fieldType":"short_text","before":null,"after":"+1 202 555 0123; +1 202 555 0145"},
		   "emails":{"fieldId":"Contact.emails","fieldType":"string_array","before":[],"after":["other@example.com"]}}},
		"mp_record_feed/2":{"sequence":2,"event_type":"record.update","record_id":"%[1]s","author_id":"%[2]s","object_id":"Contact",
		 "created_at":"2025-01-04T00:00:00Z","changes":{
		   "email":{"fieldId":"retired:obsolete","fieldType":"short_text","before":null,"after":"hidden"},
		   "alias":{"fieldId":"Contact.alias","fieldType":"short_text","before":null,"after":"hidden"}}}
	}`, contact.ID, p.SubjectID))}}
	if err := repo.run(ctx, p, func(tx *recordTx) error { return tx.restoreCollaboration(plan) }); err != nil {
		t.Fatal(err)
	}
	if len(plan.WarningDetails) != 2 || plan.WarningDetails[0].Code != "legacy_history" || plan.WarningDetails[0].Count != 1 ||
		len(plan.WarningDetails[0].Examples) != 1 || plan.WarningDetails[0].Examples[0].Field != "alias" ||
		plan.WarningDetails[1].Code != "legacy_history_retired" {
		t.Fatal(plan.WarningDetails)
	}
	h, err := repo.History(ctx, p, ref, records.HistoryQuery{Action: "update"})
	if err != nil || len(h.Items) != 1 {
		t.Fatal(h, err)
	}
	entry := h.Items[0]
	if entry.Before["phone"] != "+1 202 555 0111" || entry.After["email"] != "sample@example.com" ||
		!reflect.DeepEqual(entry.After["phones"], []any{"+1 202 555 0123", "+1 202 555 0145"}) ||
		!reflect.DeepEqual(entry.After["emails"], []any{"other@example.com"}) {
		t.Fatal(entry)
	}
}

func TestTransferCollaborationTasksAndFileOnlyComments(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"}}}`)}})
	note := fCreate(t, repo, p, "Note", map[string]any{"name": "Parent"})
	task := fCreate(t, repo, p, "Task", map[string]any{"name": "Call"})
	ref := records.Ref{Object: "Task", ID: task.ID}
	root, reply, file := records.NewID(), records.NewID(), records.NewID()
	plan := &transfer.RestorePlan{Sections: map[string][]byte{"collaboration": []byte(fmt.Sprintf(`{
		"mp_crm_task_root/1":{"object_key":"Note","record_id":"%[1]s","task_id":"%[2]s"},
		"mp_record_comment/1":{"id":"%[4]s","record_id":"%[2]s","object_id":"Task","author_id":"%[3]s",
		 "created_at":"2026-01-03T00:00:00Z","body":{"type":"doc","content":[{"type":"paragraph"}]},"attachments":["%[6]s"]},
		"mp_record_comment/2":{"id":"%[5]s","record_id":"%[2]s","object_id":"Task","author_id":"%[3]s","reply_to":"%[4]s",
		 "created_at":"2026-01-04T00:00:00Z","body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Follow up"}]}]},"attachments":[]},
		"mp_record_feed/1":{"sequence":1,"event_type":"record.update","record_id":"%[2]s","author_id":"%[3]s","object_id":"Task",
		 "created_at":"2026-01-04T00:00:00Z","changes":{
		   "completed":{"fieldId":"Task.completed","fieldType":"boolean","before":false,"after":true},
		   "descriptionMarkdown":{"fieldId":"Task.descriptionMarkdown","fieldType":"short_text","before":null,"after":"# Call\nToday"},
		   "dueAt":{"fieldId":"Task.dueAt","fieldType":"datetime","before":null,"after":"2026-01-05T00:00:00Z"}}}
	}`, note.ID, task.ID, p.SubjectID, root, reply, file))}}
	// Task.contexts can describe the same edge as mp_crm_task_root.
	if _, err := pool.Exec(ctx, `INSERT INTO `+taskContexts+`(task_id,context_id) VALUES($1,$2)`, task.ID, note.ID); err != nil {
		t.Fatal(err)
	}
	if err := repo.run(ctx, p, func(tx *recordTx) error { return tx.restoreCollaboration(plan) }); err != nil {
		t.Fatal(err)
	}
	if len(plan.Warnings) != 0 {
		t.Fatal(plan.Warnings)
	}
	var linked bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+taskContexts+` WHERE task_id=$1 AND context_id=$2)`, task.ID, note.ID).Scan(&linked); err != nil || !linked {
		t.Fatal("task context", linked, err)
	}
	page, err := repo.Comments(ctx, p, ref, "", 10)
	// This step inserts the entire thread. The publication binds receipts
	// afterwards, covered end to end by TestLegacyAttachmentRestore.
	if err != nil || len(page.Items) != 2 || page.Items[0].ID != reply || page.Items[0].ReplyTo != root || page.Items[0].Text != "Follow up" || page.Items[1].ID != root || page.Items[1].Text != "" {
		t.Fatal(page, err)
	}
	h, err := repo.History(ctx, p, ref, records.HistoryQuery{Field: "deadline"})
	if err != nil || len(h.Items) != 1 || h.Items[0].After["deadline"] != "2026-01-05T00:00:00Z" ||
		h.Items[0].Before["status"] != "open" || h.Items[0].After["status"] != "completed" {
		t.Fatal(h, err)
	}
	doc, err := document.Parse(h.Items[0].After["description"])
	if err != nil || doc.Text() != "# Call\nToday" || h.Items[0].Before["description"] != nil {
		t.Fatal(doc, err)
	}
}

func TestTransferCollaborationRejectsInvalidRows(t *testing.T) {
	a, b, card := records.NewID(), records.NewID(), records.NewID()
	tx := &recordTx{}
	cases := []map[string]archivedComment{
		{a: {ID: a, Record: card, Reply: &b}},
		{a: {ID: a, Record: card, Reply: &b}, b: {ID: b, Record: records.NewID()}},
		{a: {ID: a, Record: card, Reply: &b}, b: {ID: b, Record: card, Reply: &a}},
	}
	for _, comments := range cases {
		err := tx.writeArchivedComments(comments)
		if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "legacy_collaboration" {
			t.Fatal(err, issues)
		}
	}
	for _, item := range []struct{ key, section, payload, code string }{
		{"mp_phone_defaults/[1]", "settings", `{"singleton":1,"display_format":"bogus"}`, "legacy_setting"},
		{"mp_record_comment/[1]", "collaboration", `{"body":"invalid"}`, "legacy_collaboration"},
		{"mp_record_feed/[1]", "collaboration", `{"sequence":-1}`, "legacy_collaboration"},
	} {
		body, err := json.Marshal(map[string]json.RawMessage{item.key: json.RawMessage(item.payload)})
		if err != nil {
			t.Fatal(err)
		}
		err = tx.restoreCollaboration(&transfer.RestorePlan{Sections: map[string][]byte{item.section: body}})
		if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != item.code {
			t.Fatal(item, err, issues)
		}
	}
}
