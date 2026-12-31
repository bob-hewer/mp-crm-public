package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"

	"mpcrm/internal/cli"
	"mpcrm/internal/cli/metadatacmd"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func (f *planFixture) saveArchive(t *testing.T, document string) string {
	t.Helper()
	digest, err := f.catalog.SubmitAs(t.Context(), f.actor, f.catalog.Snapshot().Digest(), map[string]json.RawMessage{"Memo": json.RawMessage(document)})
	if err != nil {
		t.Fatal(err)
	}
	return digest
}

func TestCatalogCustomTitleAndObjectDeletion(t *testing.T) {
	f := schemaPlanFixture(t)
	const fields = `"fields":{"subject":{"type":"short_text","settings":{"label":"Subject","required":true}}}`
	const settings = `"implicitName":false,"titleField":"subject","translations":{"ru":{"fields":{"subject":"Тема"}}}`
	const source = `{` + fields + `,"settings":{` + settings + `}}`
	const deleted = `{` + fields + `,"settings":{` + settings + `,"deleted":true}}`
	f.saveArchive(t, source)
	c := f.catalog.Snapshot()
	if _, ok := c.Definitions().Objects["Memo"].Fields["name"]; ok || c.TitleField("Memo") != "subject" ||
		c.Translations("Memo")["ru"].Fields["subject"] != "Тема" {
		t.Fatal("expected a single localized title")
	}
	row, err := f.repo.Create(t.Context(), f.actor, "Memo", records.Change{Values: map[string]any{"subject": "Example"}})
	if err != nil {
		t.Fatal(err)
	}
	digest := f.saveArchive(t, deleted)
	f.launch(t)
	f.verify(t, digest, false)
	c = f.catalog.Snapshot()
	if c.HasRecordObject("Memo") || c.ObjectUse("Memo").Visible ||
		!slices.ContainsFunc(c.ManagerView().Objects, func(o metadata.ManagerObjectView) bool {
			return o.Key == "Memo" && !o.Open && len(o.Fields) == 0 && len(o.Properties) == 1 &&
				o.Properties[0].Path == "/settings/deleted" && string(o.Properties[0].Value) == "true"
		}) {
		t.Fatal("deleted object still available")
	}
	if _, err := f.repo.Get(t.Context(), f.actor, "Memo", row.ID); err == nil {
		t.Fatal("deleted object readable")
	}
	if _, err := f.catalog.SubmitAs(t.Context(), f.actor, digest, map[string]json.RawMessage{"Memo": json.RawMessage(source)}); err == nil {
		t.Fatal("reused a deleted object's key")
	}
	if f.catalog.Snapshot().Digest() != digest {
		t.Fatal("failed recreation changed the catalog")
	}
}

func TestCatalogOwnershipRechecksPendingArchive(t *testing.T) {
	ctx := t.Context()
	f := publishedFactoryFixture(t)
	rev := f.saveArchive(t, `{"settings":{"assigneeEnabled":true,"groupEnabled":true}}`)
	const off = `{"settings":{"assigneeEnabled":false,"groupEnabled":false}}`
	preview, err := f.catalog.PreviewObjects(ctx, rev, map[string]json.RawMessage{"Memo": json.RawMessage(off)})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.repo.Create(ctx, f.actor, "Memo", records.Change{Values: map[string]any{"name": "Assigned", "assigneeId": f.actor.SubjectID}})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.db.PublishObjectDefinitions(ctx, preview, rev, f.actor); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal("accepted stale archive after concurrent assignment", err)
	}
	f.verify(t, rev, false)
	f.saveArchive(t, off)
	c := f.catalog.Snapshot()
	assigned, _, _ := c.RecordField("Memo", "assignee")
	group, _, _ := c.RecordField("Memo", "group")
	if assigned.Inactive() || c.FieldUse("Memo", "assignee").Visible || !group.Inactive() {
		t.Fatal("retry must hide populated fields and archive empty fields")
	}
}

func TestCatalogArchiveRestoreAndDependencies(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	const initial = `{"fields":{"detail":{"type":"short_text"}}}`
	const archived = `{"fields":{"detail":{"type":"short_text","settings":{"archived":true}}}}`
	f.saveArchive(t, initial)
	row, err := f.repo.Create(ctx, f.actor, "Memo", records.Change{Values: map[string]any{"name": "visible", "detail": "preserved"}})
	if err != nil {
		t.Fatal(err)
	}
	digest := f.saveArchive(t, archived)
	got, err := f.repo.Get(ctx, f.actor, "Memo", row.ID)
	if _, present := got.Values["detail"]; err != nil || present {
		t.Fatal(got, err)
	}
	if _, err := f.repo.Update(ctx, f.actor, "Memo", row.ID, records.Change{Version: row.Version, Values: map[string]any{"detail": "overwritten"}}); err == nil {
		t.Fatal("archived field writable")
	}
	if _, err := f.catalog.Purge(ctx, digest, metadata.PurgeTarget{Object: "Memo", Field: "detail"}, true); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal("nonempty archive", err)
	}
	f.verify(t, digest, false)
	f.saveArchive(t, initial)
	got, err = f.repo.Get(ctx, f.actor, "Memo", row.ID)
	if err != nil || got.Values["detail"] != "preserved" {
		t.Fatal(got, err)
	}
	digest = f.saveArchive(t, `{"settings":{"archived":true},"fields":{"detail":{"type":"short_text"}}}`)
	f.launch(t)
	f.verify(t, digest, false)
	c := f.catalog.Snapshot()
	if c.HasRecordObject("Memo") || c.ObjectUse("Memo").Visible || slices.Contains(c.RelationTargetCandidates(), "Memo") {
		t.Fatal("archived object still available")
	}
	if !slices.ContainsFunc(c.ManagerView().Objects, func(o metadata.ManagerObjectView) bool {
		return o.Key == "Memo" && slices.ContainsFunc(o.Properties, func(p metadata.ManagerProperty) bool {
			return p.Path == "/settings/archived" && p.Editable && string(p.Value) == "true"
		})
	}) {
		t.Fatal("cannot restore archived object from manager")
	}
	if _, err := f.repo.Get(ctx, f.actor, "Memo", row.ID); err == nil {
		t.Fatal("archived object readable")
	}
	if _, err := f.catalog.Purge(ctx, digest, metadata.PurgeTarget{Object: "Memo"}, true); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal("populated object", err)
	}
	if _, err := f.catalog.Submit(ctx, digest, map[string]json.RawMessage{"Memo": json.RawMessage(initial)}); err != nil {
		t.Fatal(err)
	}
	got, err = f.repo.Get(ctx, f.actor, "Memo", row.ID)
	if err != nil || got.Values["detail"] != "preserved" {
		t.Fatal(got, err)
	}
	invalid := []map[string]json.RawMessage{
		{"Memo": json.RawMessage(`{"fields":{"detail":{"type":"short_text","settings":{"archived":true}},"guard":{"type":"short_text","settings":{"rules":{"required":[{"field":"detail","op":"isNull"}]}}}}}`)},
		{"Memo": json.RawMessage(`{"fields":{"detail":{"type":"short_text","settings":{"archived":true}},"label":{"type":"expression","settings":{"expressionTemplate":{"source":"{detail}"}}}}}`)},
		{"Memo": json.RawMessage(`{"settings":{"titleField":"detail"},"fields":{"detail":{"type":"short_text","settings":{"archived":true}}}}`)},
		{"Memo": json.RawMessage(`{"settings":{"archived":true},"fields":{"detail":{"type":"short_text"}}}`), "Owner": json.RawMessage(`{"fields":{"link":{"type":"relation"}},"relations":{"link":{"targets":["Memo"]}}}`)},
		{"Memo": json.RawMessage(`{"settings":{"indexes":{"fields":[{"field":"detail"}]}},"fields":{"detail":{"type":"short_text","settings":{"archived":true}}}}`)},
	}
	for index, batch := range invalid {
		_, err := f.catalog.Submit(ctx, f.catalog.Snapshot().Digest(), batch)
		if !errors.Is(err, metadata.ErrInvalidChange) {
			t.Fatal("accepted dependency", err)
		}
		if index == 0 {
			issue, ok := metadata.ObjectChangeIssue(err)
			if !ok || issue.Field != "detail" || issue.Params["location"] != "Memo · guard · required" {
				t.Fatalf("missing rule location: %+v", issue)
			}
		}
	}
}

type purgeRecorder struct{ *httptest.ResponseRecorder }

func (purgeRecorder) SetReadDeadline(time.Time) error  { return nil }
func (purgeRecorder) SetWriteDeadline(time.Time) error { return nil }

func TestCatalogOperatorPurgeReservesNames(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	rev := f.saveArchive(t, `{"fields":{"detail":{"type":"short_text","settings":{"archived":true}}}}`)
	purge := func(args ...string) error {
		operator := metadatacmd.Operator{Publisher: f.catalog}
		var result error
		var called bool
		server := cli.NewHTTPServer(func(ctx context.Context, r cli.Request, out, diag io.Writer) error {
			called = true
			result = cli.RunRemote(ctx, r.Args, out, diag, []*cobra.Command{operator.Commands()})
			return result
		}, nil, nil)
		raw, err := json.Marshal(cli.Request{Args: append([]string{"metadata", "purge"}, args...), Cwd: "/", Version: cli.Version})
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest("POST", "/command", bytes.NewReader(raw))
		request.Header.Set("Content-Type", "application/json")
		response := purgeRecorder{httptest.NewRecorder()}
		server.Handler.ServeHTTP(response, request)
		if !called {
			t.Fatal(response.Body.String())
		}
		return result
	}
	if err := purge(rev, "Memo", "detail"); err == nil {
		t.Fatal("missing confirmation")
	}
	if err := purge(f.base, "Memo", "detail", "--confirm"); err == nil {
		t.Fatal("stale confirmation")
	}
	if err := purge(rev, "Memo", "--confirm"); err == nil {
		t.Fatal("active object removed")
	}
	f.verify(t, rev, false)
	if err := purge(rev, "Memo", "detail", "--confirm"); err != nil {
		t.Fatal(err)
	}
	f.launch(t)
	var exists bool
	if err := f.db.sessionPool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid='mpcrm_data.obj_memo'::regclass AND attname='a_detail' AND NOT attisdropped)`).Scan(&exists); err != nil || exists {
		t.Fatal("column still present", err)
	}
	checkReserved := func(raw string) {
		t.Helper()
		_, err := f.catalog.SubmitAs(ctx, f.actor, f.catalog.Snapshot().Digest(), map[string]json.RawMessage{"Memo": json.RawMessage(raw)})
		issue, ok := metadata.ObjectChangeIssue(err)
		if !errors.Is(err, metadata.ErrInvalidChange) || !ok || issue.Code != "reserved_name" {
			t.Fatal("reserved name", issue, err)
		}
	}
	checkReserved(`{"fields":{"detail":{"type":"short_text"}}}`)
	checkReserved(`{"fields":{"detail":{"type":"expression","settings":{"expressionTemplate":{"source":"{name}"}}}}}`)
	rev = f.saveArchive(t, `{"settings":{"archived":true}}`)
	if err := purge(rev, "Memo", "--confirm"); err != nil {
		t.Fatal(err)
	}
	f.launch(t)
	if err := f.db.sessionPool.QueryRow(ctx, `SELECT to_regclass('mpcrm_data.obj_memo') IS NOT NULL`).Scan(&exists); err != nil || exists {
		t.Fatal("table still present", err)
	}
	checkReserved(`{}`)
}

func TestCatalogArchiveSavedView(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	const archive = `{"fields":{"rank":{"type":"integer","settings":{"archived":true}}}}`
	rev, err := f.catalog.Submit(ctx, f.base, map[string]json.RawMessage{
		"Memo":   json.RawMessage(`{"fields":{"rank":{"type":"integer"}}}`),
		"Review": json.RawMessage(`{"fields":{"memo":{"type":"relation"}},"relations":{"memo":{"targets":["Memo"]}}}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		object string
		spec   records.ViewSpec
	}{
		{"Memo", records.ViewSpec{Scope: records.SharedView, Name: "sort", Sort: []records.QuerySort{{Field: "rank"}}}},
		{"Review", records.ViewSpec{Scope: records.SharedView, Name: "related", Filter: json.RawMessage(`{"expr":"{memo.rank} * 2","op":"gt","value":"5"}`)}},
	} {
		view, err := f.repo.CreateView(ctx, f.actor, tc.object, tc.spec)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.catalog.SubmitAs(ctx, f.actor, rev, map[string]json.RawMessage{"Memo": json.RawMessage(archive)})
		if !errors.Is(err, metadata.ErrInvalidChange) {
			t.Fatalf("%s dependency: %v", tc.spec.Name, err)
		}
		if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Object != "Memo" || issue.Field != "rank" || issue.Params["location"] != tc.object+" · "+tc.spec.Name {
			t.Fatal("missing dependency address", issue)
		}
		if err := f.repo.DeleteView(ctx, f.actor, tc.object, view.ID, view.Version); err != nil {
			t.Fatal(err)
		}
	}
	linked, err := f.repo.PutLayout(ctx, f.actor, "Review", "compact", records.Layout{Revision: rev, Fields: []string{"memo"},
		Content: json.RawMessage(`[{"groups":[{"rows":[["memo"]],"settings":{"memo":{"tables":{"Memo":{"columns":["rank","name"],"filter":{"field":"rank","op":"isNull"}}}}}}]}]`)})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.catalog.SubmitAs(ctx, f.actor, rev, map[string]json.RawMessage{"Memo": json.RawMessage(archive)})
	if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Field != "rank" || issue.Params["kind"] != "filter" {
		t.Fatal("related table filter", issue, err)
	}
	linked.Content = json.RawMessage(`[{"groups":[{"rows":[["memo"]],"settings":{"memo":{"tables":{"Memo":{"columns":["rank","name"]}}}}}]}]`)
	if _, err := f.repo.PutLayout(ctx, f.actor, "Review", "compact", linked); err != nil {
		t.Fatal(err)
	}
	view, err := f.repo.CreateView(ctx, f.actor, "Memo", records.ViewSpec{Scope: records.PersonalView, Name: "columns", Columns: []records.ViewColumn{{Field: "rank", Hidden: true}, {Field: "name"}}})
	if err != nil {
		t.Fatal(err)
	}
	card, err := f.repo.PutLayout(ctx, f.actor, "Memo", "compact", records.Layout{Revision: rev, Fields: []string{"rank", "createdAt"},
		Content: json.RawMessage(`[{"groups":[{"widget":"fields","rows":[["rank"],["rank","createdAt"]],"settings":{"rank":{"title":"Rank"},"createdAt":{"title":"Created"}}}]}]`)})
	if err != nil {
		t.Fatal(err)
	}
	f.saveArchive(t, archive)
	views, err := f.repo.Views(ctx, f.actor, "Memo")
	if err != nil || len(views.Items) != 1 || views.Items[0].Version <= view.Version || !slices.Equal(views.Items[0].Columns, []records.ViewColumn{{Field: "name"}}) {
		t.Fatal("stale columns", views, err)
	}
	related, err := f.repo.EditorPage(ctx, f.actor, "Review", "compact", nil, "")
	if err != nil || related.Layout == nil || strings.Contains(string(related.Layout.Content), "rank") {
		t.Fatal("stale related column", related.Layout, err)
	}
	page, err := f.repo.EditorPage(ctx, f.actor, "Memo", "compact", nil, "")
	if err != nil || page.Layout == nil || page.Layout.Version <= card.Version || !slices.Equal(page.Layout.Fields, []string{"createdAt"}) ||
		strings.Contains(string(page.Layout.Content), "rank") || !strings.Contains(string(page.Layout.Content), "Created") {
		t.Fatal("stale card", page.Layout, err)
	}
}

func TestCatalogOperatorPurgeChecksStoredValuesWithoutJournal(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	f.saveArchive(t, `{}`)
	row, err := f.repo.Create(ctx, f.actor, "Memo", records.Change{Values: map[string]any{"name": "untouched"}})
	if err != nil {
		t.Fatal(err)
	}
	rev := f.saveArchive(t, `{"fields":{"detail":{"type":"short_text","settings":{"archived":true}}}}`)
	// Model an installation that already stored data before history was enabled.
	if _, err := f.db.sessionPool.Exec(ctx, "UPDATE mpcrm_data.obj_memo SET a_detail='kept' WHERE id=$1", row.ID); err != nil {
		t.Fatal(err)
	}
	_, err = f.catalog.Purge(ctx, rev, metadata.PurgeTarget{Object: "Memo", Field: "detail"}, true)
	if !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal(err)
	}
	f.saveArchive(t, `{"fields":{"detail":{"type":"short_text"}}}`)
	got, err := f.repo.Get(ctx, f.actor, "Memo", row.ID)
	if err != nil || got.Values["detail"] != "kept" {
		t.Fatal(got, err)
	}
}

func TestArchiveReportsFormulaLocation(t *testing.T) {
	f := schemaPlanFixture(t)
	const before = `{"fields":{"detail":{"type":"short_text"},"caption":{"type":"expression","settings":{"expressionTemplate":{"source":"{detail}"}}}}}`
	f.saveArchive(t, before)
	after := strings.Replace(before, `"type":"short_text"`, `"type":"short_text","settings":{"deleted":true}`, 1)
	_, err := f.catalog.Submit(t.Context(), f.catalog.Snapshot().Digest(), map[string]json.RawMessage{"Memo": json.RawMessage(after)})
	issue, ok := metadata.ObjectChangeIssue(err)
	if !ok || issue.Code != "archive_dependency" || issue.Field != "detail" || issue.Params["kind"] != "formula" || issue.Params["location"] != "Memo · caption" {
		t.Fatalf("formula dependency: %+v %v", issue, err)
	}
}

func TestArchiveReportsWorkflowStep(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	before := `{"fields":{"detail":{"type":"short_text"}}}`
	f.saveArchive(t, before)
	var def workflows.Definition
	if err := json.Unmarshal([]byte(`{"label":"Populate","object":"Memo","scope":"object","start":"fill","nodes":{
 "fill":{"kind":"command","commands":[{"op":"create","object":"Memo","values":{"name":{"literal":"detail"},"detail":{"literal":"note"}}}],"next":"done"},
 "done":{"kind":"end"}}}`), &def); err != nil {
		t.Fatal(err)
	}
	draft, err := f.repo.SaveWorkflow(ctx, f.actor, "populate", workflows.Draft{Definition: def})
	if err != nil {
		t.Fatal(err)
	}
	after := strings.Replace(before, `"type":"short_text"`, `"type":"short_text","settings":{"deleted":true}`, 1)
	_, err = f.catalog.Submit(ctx, f.catalog.Snapshot().Digest(), map[string]json.RawMessage{"Memo": json.RawMessage(after)})
	issue, ok := metadata.ObjectChangeIssue(err)
	if !ok || issue.Code != "archive_dependency" || issue.Field != "detail" || issue.Params["kind"] != "workflow" || issue.Params["location"] != "Populate · populate · fill" {
		t.Fatalf("workflow dependency: %+v %v", issue, err)
	}
	delete(draft.Definition.Nodes["fill"].Commands[0].Values, "detail")
	if _, err = f.repo.SaveWorkflow(ctx, f.actor, "populate", draft); err != nil {
		t.Fatal(err)
	}
	f.saveArchive(t, after)
}

func TestArchiveReportsWorkflowFilterAsAutomation(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	before := `{"fields":{"detail":{"type":"short_text"}}}`
	f.saveArchive(t, before)
	var definition workflows.Definition
	if err := json.Unmarshal([]byte(`{"label":"Match","object":"Memo","scope":"record",
	 "trigger":{"events":["update"],"filter":{"field":"detail","op":"isNull"}},
	 "start":"done","nodes":{"done":{"kind":"end"}}}`), &definition); err != nil {
		t.Fatal(err)
	}
	if _, err := f.repo.SaveWorkflow(ctx, f.actor, "match", workflows.Draft{Definition: definition}); err != nil {
		t.Fatal(err)
	}
	after := strings.Replace(before, `"type":"short_text"`, `"type":"short_text","settings":{"deleted":true}`, 1)
	_, err := f.catalog.Submit(ctx, f.catalog.Snapshot().Digest(), map[string]json.RawMessage{"Memo": json.RawMessage(after)})
	issue, ok := metadata.ObjectChangeIssue(err)
	if !ok || issue.Code != "archive_dependency" || issue.Field != "detail" || issue.Params["kind"] != "workflow" || issue.Params["location"] != "Match · match" {
		t.Fatalf("workflow filter dependency: %+v %v", issue, err)
	}
}
