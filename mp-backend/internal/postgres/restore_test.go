package postgres

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

func migrationArchive(t *testing.T, sections map[string]any) *transfer.Archive {
	t.Helper()
	var buf bytes.Buffer
	writer := zip.NewWriter(&buf)
	write := func(name string, v any) string {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		member, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = member.Write(b); err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%x", sha256.Sum256(b))
	}
	var entries []map[string]string
	for _, key := range sortedKeys(sections) {
		path := fmt.Sprintf("sections/%d", len(entries))
		entries = append(entries, map[string]string{"key": key, "path": path, "sha256": write(path, sections[key])})
	}
	write("manifest.json", map[string]any{"format": "MP_CRM", "version": 1, "entries": entries})
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	a, err := transfer.Decode(buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestRestoreArchiveAtomic(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin, human, role, record := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	task, common := records.NewID(), records.NewID()
	old, token, err := f.db.Accounts().Credential(ctx, "planadmin")
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := iam.HashPassword(ctx, "synthetic password 1!")
	if err != nil {
		t.Fatal(err)
	}
	row := func(id string, values obj) obj {
		values["record_id"] = id
		return obj{"identity": obj{"id": id, "version": 5, "created_at": "2020-03-01T10:00:00Z", "created_by_user_id": admin}, "values": values, "relations": obj{}}
	}
	trashed := records.NewID()
	oldData := row(trashed, obj{"name": "Sample"})
	oldData["identity"].(obj)["deleted_at"] = "2020-03-03T10:00:00Z"
	data := row(record, obj{"name": "Sample"})
	data["relations"] = obj{"ownerLink": []obj{{"source_id": record, "target_id": admin}}}
	sections := obj{
		"entity:Note": obj{"key": "Note", "titleField": "name", "formatVersion": 2, "indexes": []obj{{"key": "uniqueName", "fields": []string{"name"}, "unique": true}}, "fields": obj{"name": obj{"type": "short_text"}, "owner": obj{"type": "relation"}}, "relations": obj{"ownerLink": obj{"sourceField": "owner", "kind": "many_to_one", "target": "User"}}, "access": obj{"ownerField": "owner"}},
		"layout:Note:detail": json.RawMessage(`{"entity":"Note","kind":"detail","formatVersion":5,
			"main":{"kind":"group","children":[{"kind":"field","field":"name"}]},
			"tabs":[{"id":"summary","widgets":[{"kind":"field","field":"name","title":"Summary"}]}],
			"cardTabs":[{"id":"start","sectionIds":["summary"]}]}`),
		"records:Note": obj{record: data, trashed: oldData},
		"records:Task": obj{task: row(task, obj{"name": "Settled", "completed": true, "completedAt": "2020-03-02T10:00:00Z",
			"priority": "urgent", "allDay": true, "isCrmRoot": true, "workflowStatus": "completed", "rollUpDueDate": false})},
		"counters":     obj{"Note": obj{"count": 24}},
		"records:Role": obj{common: row(common, obj{"name": "Everyone", "systemKey": "common"}), role: row(role, obj{"name": "Custom"})},
		"records:User": obj{admin: row(admin, obj{"isSystemAdministrator": true, "username": "oldadmin", "email": "old@example.com", "displayName": "Moved owner"}), human: row(human, obj{"isSystemAdministrator": false, "accountType": "human", "username": "otheruser", "displayName": "Person"})},
		"credentials":  obj{"auth_credential/1": obj{"user_id": admin, "password_hash": "discard"}, "auth_credential/2": obj{"user_id": human, "password_hash": verifier}},
		"access": obj{
			"access_role_permission/2": obj{"role_id": common, "object_key": "$admin.jobs", "action": "read", "scope": "all"},
			"access_role_permission/3": obj{"role_id": role, "object_key": "$admin.apiKeys", "action": "update", "scope": "all"},
			"access_user_role/1":       obj{"source_id": human, "target_id": role}, "access_role_permission/1": obj{"role_id": role, "object_key": "Note", "action": "read", "scope": "own", "field_key": ""}},
	}
	choice := transfer.Selection{Restore: true}
	process := func(a *transfer.Archive, digest string) (transfer.Review, error) {
		return a.Process(ctx, f.actor, choice, digest, f.catalog, f.repo)
	}
	unchanged := func() {
		t.Helper()
		var count int
		if e := f.db.sessionPool.QueryRow(ctx, "SELECT count(*) FROM "+accountIdentities+" WHERE id IN ($1,$2,$3)", role, human, record).Scan(&count); e != nil || count != 0 || f.catalog.Snapshot().Digest() != f.base {
			t.Fatal("restore leaked across rollback", e)
		}
	}
	sections["collaboration"] = obj{"mp_record_comment/bad": obj{"id": "invalid"}}
	if _, err := process(migrationArchive(t, sections), ""); err == nil {
		t.Fatal("invalid comment accepted")
	}
	unchanged()
	delete(sections, "collaboration")
	archive := migrationArchive(t, sections)
	preview, err := process(archive, "")
	if err != nil {
		t.Fatal(err, records.ValidationIssues(err))
	}
	if preview.Records != 5 || len(preview.Unsupported) != 0 || len(preview.Selected) != len(sections) || len(preview.Warnings) > 0 {
		t.Fatal(preview)
	}
	unchanged()
	if _, err := process(archive, "wrong"); !errors.Is(err, records.ErrConflict) || !errors.Is(err, transfer.ErrRestorePreviewStale) {
		t.Fatal("digest", err)
	}
	operation, err := f.repo.BeginTransfer(ctx, f.actor, "restore")
	if err != nil {
		t.Fatal(err)
	}
	done, err := archive.Process(operation, f.actor, choice, preview.Digest, f.catalog, f.repo)
	if err != nil {
		t.Fatal(err)
	}
	if done.Revision == f.base {
		t.Fatal("missing publication")
	}
	f.launch(t)
	if f.catalog.Snapshot().Digest() != done.Revision {
		t.Fatal("catalog not durable")
	}
	receipts, err := f.repo.TransferHistory(ctx, f.actor, 50, 0)
	if err != nil || len(receipts) != 1 || receipts[0].Kind != "restore" || receipts[0].State != "succeeded" ||
		receipts[0].Records != 5 || receipts[0].Objects != len(done.Objects) || receipts[0].Warnings != len(done.Warnings) {
		t.Fatalf("restored receipt after restart: %+v, %v", receipts, err)
	}
	checkRestoredLayout(t, f)
	if id, hash, err := f.db.Accounts().Credential(ctx, "planadmin"); err != nil || id != old || hash != token {
		t.Fatal("installation login changed")
	}
	if id, hash, err := f.db.Accounts().Credential(ctx, "otheruser"); err != nil || id != human || hash != verifier {
		t.Fatal("member not transferred")
	}
	check := func(id, resource, action string, want bool) {
		t.Helper()
		if got := f.catalog.Snapshot().AllowsResource("admin", resource, action, access.Membership{Roles: map[string]bool{id: true}}); got != want {
			t.Fatalf("imported %s/%s = %v", resource, action, got)
		}
	}
	check(metadata.GeneralRoleID, "jobs", "read", true)
	check(metadata.GeneralRoleID, "jobs", "update", false)
	check(role, "apiKeys", "update", true)
	check(role, "metadata", "update", false)
	var ok bool
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT "+schema.TrashColumn+" AND deleted_at IS NOT NULL FROM "+objectTable("Note")+" JOIN "+lifecycle+" USING(id) WHERE id=$1", trashed).Scan(&ok); err != nil || !ok {
		t.Fatal("deleted duplicate", err)
	}
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT "+attr("name")+"='Moved owner' AND "+attr("login")+"='planadmin' FROM "+accountUsers+" WHERE id=$1", old).Scan(&ok); err != nil || !ok {
		t.Fatal("admin profile", err)
	}
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT "+attr("completedAt")+"='2020-03-02T10:00:00Z' AND "+attr("isCrmRoot")+" AND "+attr("importedWorkflowStatus")+"='completed' AND NOT "+attr("importedRollUpDueDate")+" AND "+attr("status")+"='completed' FROM "+objectTable("Task")+" WHERE id=$1", task).Scan(&ok); err != nil || !ok {
		t.Fatal("task state", err)
	}
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT "+attr("priority")+"='urgent' AND "+attr("allDay")+" FROM "+objectTable("Task")+" WHERE id=$1", task).Scan(&ok); err != nil || !ok {
		t.Fatal("task calendar fields", err)
	}
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT next_value=25 FROM "+numberCounters+" WHERE object_key='Note' AND field_key='$untitled'").Scan(&ok); err != nil || !ok {
		t.Fatal("counter position", err)
	}
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT "+attr("ownerId")+"=$2 AND "+attr("createdById")+"=$2 AND "+attr("createdAt")+"='2020-03-01T10:00:00Z' AND version=5 FROM "+objectTable("Note")+" JOIN "+lifecycle+" USING(id) WHERE id=$1", record, old).Scan(&ok); err != nil || !ok {
		t.Fatal("record envelope", err)
	}
	if _, err := process(archive, preview.Digest); !errors.Is(err, records.ErrConflict) {
		t.Fatal("replay", err)
	}
	if _, err := process(archive, ""); !errors.Is(err, transfer.ErrRestoreAlreadyApplied) {
		t.Fatal("completed migration with custom objects", err)
	}
}

func checkRestoredLayout(t *testing.T, f *planFixture) {
	t.Helper()
	schema, err := f.repo.RecordSchema(t.Context(), f.actor, "Note")
	if err != nil || schema.TitleField != "name" {
		t.Fatal("missing card title", err, schema.TitleField)
	}
	const path = "/records/Note/layouts/detail"
	read := func() records.Layout {
		t.Helper()
		status, body, _ := editorRequest(t, f.repo, f.actor, "GET", path, "", "")
		var page records.EditorPage
		if err := json.Unmarshal([]byte(body), &page); err != nil || status != 200 || page.Layout == nil ||
			page.Layout.Fields == nil || len(page.Layout.Fields) != 0 || len(page.Schema.Fields) != 0 || page.Schema.TitleField != "" {
			t.Fatal("title must not be a body dependency", status, err, body)
		}
		var tabs []struct {
			Groups []struct {
				Section  int
				Rows     [][]string
				Settings map[string]struct{ Title string }
			}
		}
		if err := json.Unmarshal(page.Layout.Content, &tabs); err != nil || len(tabs) != 1 || len(tabs[0].Groups) != 1 {
			t.Fatal("missing title-only layout", err, tabs)
		}
		group := tabs[0].Groups[0]
		if group.Section != 0 || group.Rows == nil || len(group.Rows) != 0 || len(group.Settings) != 0 {
			t.Fatal("title must not appear in body rows or settings", group)
		}
		return *page.Layout
	}
	layout := read()
	duplicate := layout
	duplicate.Fields = []string{"name", "name"}
	raw, _ := json.Marshal(duplicate)
	if status, _, _ := editorRequest(t, f.repo, f.actor, "PUT", path, string(raw), ""); status != 400 {
		t.Fatal("duplicate dependency accepted", status)
	}
	raw, _ = json.Marshal(layout)
	if status, body, _ := editorRequest(t, f.repo, f.actor, "PUT", path, string(raw), ""); status != 200 {
		t.Fatal(status, body)
	}
	if read().Version <= layout.Version {
		t.Fatal("layout version did not advance")
	}
}

func TestRestoreArchiveSingleUseWithoutCatalogChange(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	id := records.NewID()
	archive := migrationArchive(t, obj{"access": obj{}, "records:User": obj{id: obj{"identity": obj{"id": id}, "values": obj{"record_id": id, "accountType": "human", "displayName": "Owner", "isSystemAdministrator": true}, "relations": obj{}}}})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil {
		t.Fatal(err)
	}
	done, err := process(preview.Digest)
	if err != nil || done.Revision != f.base {
		t.Fatal("expected data-only migration", err)
	}
	f.launch(t)
	if _, err = process(preview.Digest); !errors.Is(err, records.ErrConflict) || !errors.Is(err, transfer.ErrRestoreAlreadyApplied) {
		t.Fatal("duplicate migration after restart", err)
	}
	if _, err = process(""); !errors.Is(err, records.ErrConflict) || !errors.Is(err, transfer.ErrRestoreAlreadyApplied) {
		t.Fatal("installation already migrated", err)
	}
}

func TestRestoreArchiveTargetConflicts(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin := records.NewID()
	archive := migrationArchive(t, obj{
		"access":       obj{},
		"records:User": obj{admin: obj{"identity": obj{"id": admin}, "values": obj{"record_id": admin, "isSystemAdministrator": true}, "relations": obj{}}},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil {
		t.Fatal(err)
	}
	blocked := func(digest string, want error) {
		t.Helper()
		if _, err := process(digest); !errors.Is(err, records.ErrConflict) || !errors.Is(err, want) {
			t.Fatalf("want %v, got %v", want, err)
		}
	}
	createTask := func() records.Row {
		return fCreate(t, f.repo, f.actor, "Task", obj{"name": "Trial", "status": "open"})
	}
	trash := func(task records.Row) {
		t.Helper()
		if err := f.repo.Delete(ctx, f.actor, "Task", task.ID, task.Version); err != nil {
			t.Fatal(err)
		}
	}
	first := createTask()
	blocked(preview.Digest, transfer.ErrRestoreNotEmpty)
	trash(first)
	blocked(preview.Digest, transfer.ErrRestoreTaskTrash)
	second := createTask()
	blocked("", transfer.ErrRestoreNotEmpty)
	trash(second)
	blocked("", transfer.ErrRestoreTaskTrash)
	layout, err := f.repo.PutLayout(ctx, f.actor, "Task", "detail", records.Layout{
		Revision: f.base, Fields: []string{"name"}, Content: []byte(`[]`),
	})
	if err != nil {
		t.Fatal(err)
	}
	blocked("", transfer.ErrRestoreNotEmpty)
	if err = f.repo.DeleteLayout(ctx, f.actor, "Task", "detail", layout.Version); err != nil {
		t.Fatal(err)
	}
	blocked("", transfer.ErrRestoreTaskTrash)
	taskType := fCreate(t, f.repo, f.actor, "TaskType", obj{"name": "Trial"})
	if err = f.repo.Delete(ctx, f.actor, "TaskType", taskType.ID, taskType.Version); err != nil {
		t.Fatal(err)
	}
	blocked("", transfer.ErrRestoreNotEmpty)
	if _, err := f.catalog.SubmitAs(ctx, f.actor, f.base, schemaDocument(initialPlanObject)); err != nil {
		t.Fatal(err)
	}
	blocked(preview.Digest, transfer.ErrRestorePreviewStale)
	blocked("", transfer.ErrRestoreNotEmpty)
}

func TestRestoreArchiveFormulaTitle(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	type obj = map[string]any
	admin, id := records.NewID(), records.NewID()
	const source = `let result = ""; let first = ""; let last = ""; let middle = "";
		if (a != null) { first = a; }
		if (b != null) { last = " " + b; }
		if (c != null) { middle = " " + c; }
		result = first + middle + last; return result;`
	archive := migrationArchive(t, obj{
		"access":       obj{},
		"records:User": obj{admin: obj{"identity": obj{"id": admin}, "values": obj{"record_id": admin, "accountType": "human", "displayName": "Owner", "isSystemAdministrator": true}, "relations": obj{}}},
		"entity:Client": obj{"key": "Client", "formatVersion": 2, "titleField": "name", "fields": obj{
			"name": obj{"type": "short_text", "formula": obj{"enabled": true, "expression": source}},
			"a":    obj{"type": "short_text"}, "b": obj{"type": "short_text"}, "c": obj{"type": "short_text"},
			"caption": obj{"type": "short_text", "formula": obj{"enabled": true, "expression": `return name + "!";`}},
		}},
		"records:Client": obj{id: obj{"identity": obj{"id": id, "version": 5, "created_by_user_id": admin},
			"values": obj{"record_id": id, "name": "Historic", "caption": "Historic!", "a": "A", "b": "B"}, "relations": obj{}}},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || len(preview.Warnings) != 0 {
		t.Fatal(preview.Warnings, err)
	}
	if _, err := process(preview.Digest); err != nil {
		t.Fatal(err)
	}
	f.launch(t)
	view, err := f.repo.RecordSchema(ctx, f.actor, "Client")
	if err != nil || view.TitleField != "name" || view.Fields["name"].Create || view.Fields["name"].Update {
		t.Fatal(view.TitleField, view.Fields["name"], err)
	}
	saved, err := f.repo.Get(ctx, f.actor, "Client", id)
	if err != nil || saved.Values["name"] != "Historic" || saved.Version != 5 {
		t.Fatal(saved, err)
	}
	if _, err := f.repo.Update(ctx, f.actor, "Client", id, records.Change{Version: saved.Version, Values: obj{"name": "manual"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatalf("manual formula edit: %v", err)
	}
	check := func(n records.Node, want string) {
		t.Helper()
		out, err := f.repo.ProjectDraft(ctx, f.actor, n, nil, nil)
		if err != nil || len(out.Preview) != 1 || out.Preview[0].Values["name"] != want || out.Preview[0].Values["caption"] != want+"!" {
			t.Fatal("preview", out, err)
		}
		change := records.Change{Version: n.Version, Values: n.Values}
		var row records.Row
		if n.Version == 0 {
			change.ID = n.ID
			row, err = f.repo.Create(ctx, f.actor, n.Object, change)
		} else {
			row, err = f.repo.Update(ctx, f.actor, n.Object, n.ID, change)
		}
		if err != nil || row.Values["name"] != want || row.Values["caption"] != want+"!" {
			t.Fatal("write", row, err)
		}
		got, err := f.repo.Get(ctx, f.actor, n.Object, n.ID)
		if err != nil || got.Values["name"] != want || got.Values["caption"] != want+"!" {
			t.Fatal("read", got, err)
		}
	}
	check(records.Node{Object: "Client", ID: id, Version: saved.Version, Values: obj{"c": "C"}}, "A C B")
	check(records.Node{Object: "Client", ID: records.NewID(), Values: obj{"a": nil, "b": "B", "c": ""}}, "  B")
}
