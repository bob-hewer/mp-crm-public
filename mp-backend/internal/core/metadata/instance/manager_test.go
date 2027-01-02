package instance

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

// Keep the files, compiler, journal and published cache real. Only PostgreSQL's
// transaction result and subsequent availability are under the test's control.
type submitRecoveryFixture struct {
	service              *publication.Service
	files                *Files
	db                   publication.Acceptance
	base, next, accepted string
	preparedRecords      string
	documents            map[string]json.RawMessage
	objectDir            string
	firstLead            []byte
	roleKeys             map[string]string
	roleKeyReads         int
}

func newSubmitRecoveryFixture(t *testing.T) *submitRecoveryFixture {
	t.Helper()
	root, state, obj, docs := saveFixture(t)
	docs["Lead"] = json.RawMessage("{ \"fields\": {\"title\": {\"type\": \"short_text\"}} }\n")
	f := &submitRecoveryFixture{documents: docs, objectDir: obj, roleKeys: map[string]string{}}
	f.db.Apply = func(_ context.Context, c *metadata.Catalog, install bool, expected string) error {
		if !install || expected != "" {
			t.Fatal("expected a fresh installation")
		}
		f.accepted = c.Digest()
		return nil
	}
	f.db.Current = func(ctx context.Context) (string, error) { return f.accepted, ctx.Err() }
	f.files = NewFiles(root, state)
	f.service = publication.New(resources.Factory(), f.files, publication.Acceptance{
		Apply: func(ctx context.Context, c *metadata.Catalog, install bool, expected string) error {
			return f.db.Apply(ctx, c, install, expected)
		},
		Current:  func(ctx context.Context) (string, error) { return f.db.Current(ctx) },
		RoleKeys: func(context.Context) (map[string]string, error) { f.roleKeyReads++; return maps.Clone(f.roleKeys), nil },
		PublishSheetImport: func(ctx context.Context, c *metadata.Catalog, base string, p access.Principal, sheet bulk.SheetJob) (jobs.Job, error) {
			return f.db.PublishSheetImport(ctx, c, base, p, sheet)
		},
		PublishObjectACL: func(ctx context.Context, c *metadata.Catalog, revision string, p access.Principal, object string) error {
			return f.db.PublishObjectACL(ctx, c, revision, p, object)
		},
		PublishFieldOption: func(ctx context.Context, c *metadata.Catalog, revision string, p access.Principal, input records.OptionRequest) error {
			return f.db.PublishFieldOption(ctx, c, revision, p, input)
		},
		FieldHasValues: func(context.Context, *metadata.Catalog, string, string) (bool, error) { return false, nil },
		PublishObjectDefinitions: func(ctx context.Context, c *metadata.Catalog, revision string, p access.Principal, retypes ...metadata.RetypeConfirmation) error {
			return f.db.PublishObjectDefinitions(ctx, c, revision, p, retypes...)
		},
	}, func(c *metadata.Catalog) { f.preparedRecords = c.Digest() })
	if err := f.service.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	first, err := os.ReadFile(filepath.Join(obj, "Lead.json"))
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertSource(t, first, 1, []byte("{}"))
	f.firstLead = first
	f.base = f.accepted
	next, err := f.candidate(docs)
	if err != nil {
		t.Fatal(err)
	}
	f.next = next.Digest()
	if f.next == f.base {
		t.Fatal("expected distinct initial and candidate revisions")
	}
	return f
}

func TestTaskFieldScopeManager(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	actor := access.Principal{SubjectID: records.NewID()}
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, _ string, _ access.Principal, _ ...metadata.RetypeConfirmation) error {
		f.accepted = next.Digest()
		return nil
	}
	task := func(view metadata.ManagerView) metadata.ManagerObjectView {
		t.Helper()
		for _, object := range view.Objects {
			if object.Key == "Task" {
				return object
			}
		}
		t.Fatal("missing Task")
		return metadata.ManagerObjectView{}
	}
	view, err := f.service.View(ctx)
	if err != nil || string(task(view).OverrideSource) != "{}" || !task(view).AddFields || !task(view).AddRelations || task(view).Instance {
		t.Fatal("initial factory manager", task(view), err)
	}
	for _, invalid := range []string{
		`{"settings":{"taskFieldScopes":{"status":"all"}}}`,
		`{"settings":{"taskFieldScopes":{"missing":"inbox"}}}`,
		`{"fields":{"note":{"type":"short_text"}},"settings":{"taskFieldScopes":{"note":"board:not-a-uuid"}}}`,
		`{"fields":{"note":{"type":"short_text"}},"settings":{"taskFieldScopes":{"note":"hidden"}}}`,
		`{"fields":{"note":{"type":"short_text","settings":{"required":true}}},"settings":{"taskFieldScopes":{"note":"inbox"}}}`,
		`{"fields":{"note":{"type":"short_text","settings":{"rules":{"required":[{"field":"name","op":"eq","value":"Test"}]}}},"settings":{"taskFieldScopes":{"note":"inbox"}}}`,
	} {
		if _, err := f.service.PreviewObjects(ctx, f.base, map[string]json.RawMessage{"Task": json.RawMessage(invalid)}); err == nil {
			t.Fatal("accepted invalid task scope", invalid)
		}
	}
	doc := json.RawMessage(`{"fields":{"name":{"type":"integer"},"note":{"type":"short_text"}},"settings":{"taskFieldScopes":{"note":"inbox"},"openCard":"dialog","createCalendarCard":"panel","openBoardCard":"panel"}}`)
	revision, err := f.service.SubmitAs(ctx, actor, f.base, map[string]json.RawMessage{"Task": doc})
	if err != nil {
		t.Fatal(err)
	}
	view, err = f.service.View(ctx)
	if err != nil || revision != view.Revision {
		t.Fatal(view.Revision, err)
	}
	item := task(view)
	want := map[string]string{
		"/settings/objectType": `"system"`,
		"/settings/openCard":   `"dialog"`, "/settings/createCard": "",
		"/settings/openRelatedCard": "", "/settings/createRelatedCard": "",
		"/settings/openCalendarCard": "", "/settings/createCalendarCard": `"panel"`,
		"/settings/openBoardCard": `"panel"`, "/settings/createBoardCard": "",
		"/settings/taskFieldScopes": `{"note":"inbox"}`, "/settings/searchFields": "", "/settings/kanbanColumns": "",
	}
	for _, prop := range item.Properties {
		value, found := want[prop.Path]
		if !found || prop.Editable != (prop.Path != "/settings/objectType") || string(prop.Value) != value {
			t.Fatalf("unexpected task setting %s = %s", prop.Path, prop.Value)
		}
		delete(want, prop.Path)
	}
	if len(want) != 0 {
		t.Fatal("missing task settings", want)
	}
	if !bytes.Contains(item.OverrideSource, []byte(`"note"`)) || bytes.Contains(item.OverrideSource, []byte(`"name"`)) {
		t.Fatal("expected only local source", string(item.OverrideSource))
	}
	c := f.service.Snapshot()
	if c.FieldAccess("Task", "name").Open || !c.FieldAccess("Task", "note").Open ||
		c.Definitions().Objects["Task"].Fields["name"].Type != "short_text" || !c.ObjectUse("Task").ServiceOnly {
		t.Fatal("factory protection changed")
	}
	replacement := bytes.Replace(item.OverrideSource, []byte(`"inbox"`), []byte(`"all"`), 1)
	next, err := f.service.PreviewObjects(ctx, revision, map[string]json.RawMessage{"Task": replacement})
	if err != nil || next.TaskFieldScopes()["note"] != "all" || next.Definitions().Objects["Task"].Fields["note"].Type != "short_text" || next.HasSameAdminSettings(c) {
		t.Fatal("replacement lost a custom field or bypassed scope protection", err)
	}
	routes := bytes.Replace(item.OverrideSource, []byte(`"settings":{`), []byte(`"settings":{"kanbanColumns":[{"field":"status","key":"open","disabledTargets":["completed"]}],`), 1)
	changed, err := f.service.PreviewObjects(ctx, revision, map[string]json.RawMessage{"Task": routes})
	if err != nil || changed.HasSameAdminSettings(c) || changed.FieldAccess("Task", "status").Open || changed.TaskFieldScopes()["note"] != "inbox" {
		t.Fatal("changing task routes must be administrator-only and retain status protection", err)
	}
	view.RestrictAdminSettings()
	restricted := task(view)
	if restricted.OverrideSource != nil {
		t.Fatal("override leaked to delegated manager")
	}
	for _, prop := range restricted.Properties {
		if (prop.Path == "/settings/taskFieldScopes" || prop.Path == "/settings/kanbanColumns") && (prop.Editable || prop.Value != nil) {
			t.Fatal("private task scope leaked to delegated manager")
		}
	}
}

func TestManagerReservesNewDescriptionForRichText(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	user := access.Principal{SubjectID: records.NewID()}
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, _ string, _ access.Principal, _ ...metadata.RetypeConfirmation) error {
		f.accepted = next.Digest()
		return nil
	}
	legacy := json.RawMessage(`{"fields":{"description":{"type":"long_text"}}}`)
	for _, object := range []string{"Lead", "NewObject"} {
		docs := map[string]json.RawMessage{object: legacy}
		_, err := f.service.SubmitAs(ctx, user, f.base, docs)
		issue, ok := metadata.ObjectChangeIssue(err)
		if !errors.Is(err, metadata.ErrInvalidChange) || !ok || issue.Object != object || issue.Code != "reserved_name" || issue.Path != "/fields/description/type" || f.accepted != f.base {
			t.Fatalf("%s: expected a rejected new description, got %+v (%v)", object, issue, err)
		}
		if _, err := f.service.PreviewObjects(ctx, f.base, docs); !errors.Is(err, metadata.ErrInvalidChange) {
			t.Errorf("%s: preview accepted a reserved key: %v", object, err)
		}
	}
	// Install a pre-existing text field outside browser authoring.
	f.db.Apply = func(_ context.Context, next *metadata.Catalog, _ bool, _ string) error {
		f.accepted = next.Digest()
		return nil
	}
	base, err := f.service.Submit(ctx, f.base, map[string]json.RawMessage{"Lead": legacy})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.SubmitAs(ctx, user, base, map[string]json.RawMessage{
		"Lead":      json.RawMessage(`{"fields":{"description":{"type":"long_text","settings":{"label":"Notes"}}}}`),
		"NewObject": json.RawMessage(`{"fields":{"description":{"type":"rich_text"}}}`),
	}); err != nil {
		t.Fatal(err)
	}
}

func TestSubmitCatalogAsUsesIndependentVersionedSource(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	const id = "a4326ff0-310a-4fdb-ab1d-c6d3ab8d29a6"
	const file = "definition/catalogs/" + id + ".json"
	user := access.Principal{SubjectID: records.NewID()}
	doc := json.RawMessage(`{"key":"regions","name":"Regions","options":[{"key":"north","label":"North"}]}`)
	reject := true
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, expected string, p access.Principal, retypes ...metadata.RetypeConfirmation) error {
		if expected != f.accepted || p.SubjectID != user.SubjectID || len(retypes) != 0 {
			t.Fatal("wrong catalog publication preconditions")
		}
		if reject {
			return records.ErrForbidden
		}
		f.accepted = next.Digest()
		return nil
	}
	submit := func(expected string) (string, error) {
		return f.service.SubmitCatalogAs(ctx, user, expected, id, doc)
	}
	for _, invalid := range []string{
		`{"name":"Regions","options":[]}`,
		`{"key":"Regions","name":"Regions","options":[]}`,
		`{"key":"regions","name":"Regions","options":[{"key":"north","label":"North","icon":"IconNorth"}]}`,
		`{"key":"regions","name":"Regions","options":[{"key":"north","label":"North","color":"blue-500"}]}`,
		`{"key":"regions","name":"Regions","options":[{"key":"north","label":"North","labels":{"fr":"Nord"}}]}`,
	} {
		if _, err := f.service.SubmitCatalogAs(ctx, user, f.base, id, json.RawMessage(invalid)); !errors.Is(err, metadata.ErrInvalidChange) {
			t.Fatal("accepted invalid catalog", invalid, err)
		}
	}
	if _, err := submit(f.base); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	f.checkJournal(t, false)
	if raw, err := f.files.ReadOverride(publication.CatalogDefinitions, id); err != nil || raw != nil {
		t.Fatal("rejected publication wrote a catalog", err)
	}
	reject = false
	revision, err := submit(f.base)
	if err != nil || revision == f.base || revision != f.accepted {
		t.Fatal(revision, err)
	}
	testmetadata.AssertSource(t, f.service.Snapshot().SourceFiles()[file], 1, doc)
	if _, err := f.service.SubmitCatalogAs(ctx, user, revision, records.NewID(), doc); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal("duplicate catalog key accepted", err)
	}
	if _, err := submit(f.base); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal("stale revision accepted", err)
	}
	reject = true
	if _, err := submit(revision); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unchanged catalog skipped authorization", err)
	}
	reject = false
	doc = json.RawMessage(`{"key":"areas","name":"Regions","options":[{"key":"north","label":"Northern","labels":{"ru":"Север","en":"North"},"color":"primary","icon":"map-pin-filled"}]}`)
	if next, err := submit(revision); err != nil || next == revision {
		t.Fatal(next, err)
	}
	raw, err := os.ReadFile(filepath.Join(f.files.directory, file))
	if err != nil || !bytes.Equal(raw, f.service.Snapshot().SourceFiles()[file]) {
		t.Fatal("accepted snapshot differs from disk", err)
	}
	testmetadata.AssertSource(t, raw, 2, doc)
	f.checkJournal(t, false)
	f.checkFiles(t, false)
}

func TestStandaloneOptionsKeepStoredKeys(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	p := access.Principal{SubjectID: records.NewID()}
	f.db.PublishObjectDefinitions = func(ctx context.Context, next *metadata.Catalog, base string, actor access.Principal, _ ...metadata.RetypeConfirmation) error {
		if base != f.accepted || actor.SubjectID != p.SubjectID {
			t.Fatal("lost publication preconditions")
		}
		return schema.Publish(ctx, next, base, func(_ context.Context, change schema.Publication) (string, error) {
			prior, err := json.Marshal(f.service.Snapshot().Definitions())
			if err != nil {
				return "", err
			}
			if err = change.CheckTransition(prior, change.Definition); err != nil {
				return "", err
			}
			f.accepted = next.Digest()
			return f.accepted, nil
		})
	}
	id := metadata.FieldCatalogID("Inquiry", "channel")
	doc := json.RawMessage(`{"settings":{"label":"Inquiry","pluralLabel":"Inquiries","translations":{"ru":{"label":"Заявка","fields":{"channel":"Канал"}}}},"fields":{
		"note":{"type":"short_text"},
		"channel":{"type":"enum","settings":{"label":"Channel","options":["web","phone"],"required":true}},
		"channels":{"type":"multi_enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + id + `"}}},
		"extra":{"type":"multi_enum","settings":{"allowCustomOptions":true}}
	}}`)
	objects := map[string]json.RawMessage{"Inquiry": doc}
	preview, err := f.service.PreviewObjects(ctx, f.base, objects)
	if err != nil {
		t.Fatal(err)
	}
	generated := preview.ManagerView().OptionCatalogs[id]
	if !generated.MultiUse || generated.Key != "inquiryChannel" || generated.Name != "Inquiry · Channel" || generated.Names["ru"] != "Заявка · Канал" {
		t.Fatal("missing generated catalog", generated)
	}
	digest, err := f.service.SubmitAs(ctx, p, f.base, objects)
	if err != nil || digest != preview.Digest() {
		t.Fatal("preview and acceptance differ", digest, err)
	}
	if _, err := records.DecodeValues(preview, p, "Inquiry", map[string]any{"extra": []any{"custom"}}, false); err != nil {
		t.Fatal("empty list lost allowCustomOptions", err)
	}
	publish := func(doc string) *metadata.Catalog {
		t.Helper()
		if _, err := f.service.SubmitCatalogAs(ctx, p, f.accepted, id, json.RawMessage(doc)); err != nil {
			t.Fatal(err)
		}
		return f.service.Snapshot()
	}
	c := publish(`{"name":"Channels","key":"channels","options":["web"]}`)
	row := records.Row{ID: records.NewID(), Version: 2, Values: map[string]any{
		"channel": "phone", "channels": []any{"phone", "web"},
	}}
	g, err := records.NewGraph(c, "Inquiry", row)
	if err != nil {
		t.Fatal(err)
	}
	if err := g.Root().Assign(map[string]any{"note": "updated"}); err != nil {
		t.Fatal(err)
	}
	decoder := records.NewCommandDecoder(c)
	if _, err := decoder.NormalizeDraftRecord(p, g.Root()); err != nil {
		t.Fatal(err)
	}
	input, err := decoder.ValidateGraph(g, p)
	if err != nil || !reflect.DeepEqual(input[g.Root().Ref()].Columns, map[string]any{"note": "updated"}) {
		t.Fatal("patch revalidated or rewrote an untouched option", input, err)
	}
	for key, value := range row.Values {
		if !reflect.DeepEqual(g.Root().Current()[key], value) {
			t.Fatal("lost original value", key)
		}
		if _, err := records.DecodeValues(c, p, "Inquiry", map[string]any{key: value}, false); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("assigned a removed key", key, err)
		}
	}
	c = publish(`{"name":"Channels","key":"sources","options":["web",{"key":"phone","label":"Call","labels":{"ru":"Звонок","en":"Call"},"color":"primary","icon":"phone-filled"}]}`)
	if _, err := records.DecodeValues(c, p, "Inquiry", row.Values, false); err != nil {
		t.Fatal("recreated key unavailable", err)
	}
	list := c.ManagerView().OptionCatalogs[id]
	if !list.MultiUse || list.Key != "sources" {
		t.Fatal("missing shared catalog metadata", list)
	}
	for key := range row.Values {
		field, _, ok := c.RecordField("Inquiry", key)
		if !ok || c.OptionSource("Inquiry", key) != id || !reflect.DeepEqual(field.Settings["options"], list.Options) {
			t.Fatal("shared field lacks current options", key)
		}
	}
}

func (f *submitRecoveryFixture) checkFiles(t *testing.T, committed bool) {
	t.Helper()
	for key, saved := range f.documents {
		acl, err := os.ReadFile(filepath.Join(f.files.directory, "acl", "objects", key+".json"))
		if key != "Note" || committed {
			if err != nil {
				t.Fatal(err)
			}
			testmetadata.AssertObjectACL(t, acl, 1, testmetadata.InitialGeneralGrants(), nil)
		} else if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("uncommitted Note ACL is visible: %s (%v)", acl, err)
		}

		got, err := os.ReadFile(filepath.Join(f.objectDir, key+".json"))
		if !committed {
			if key == "Note" {
				if !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("uncommitted Note is visible: %q, %v", got, err)
				}
				continue
			}
			if err != nil || !bytes.Equal(got, f.firstLead) {
				t.Fatalf("uncommitted write changed %s: %s (%v)", key, got, err)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		revision := 1
		if key == "Lead" {
			revision = 2
		}
		testmetadata.AssertSource(t, got, revision, saved)
	}
}

func (f *submitRecoveryFixture) checkJournal(t *testing.T, want bool) {
	t.Helper()
	if got, err := hasObjectSave(f.files.stateDir); err != nil || got != want {
		t.Fatalf("pending journal = %v, %v, want %v", got, err, want)
	}
}

func (f *submitRecoveryFixture) checkView(t *testing.T, want string) {
	t.Helper()
	v, err := f.service.View(t.Context())
	if want == "" {
		if err == nil || v.Revision != "" {
			t.Fatalf("unconfirmed revision visible: %q, %v", v.Revision, err)
		}
	} else if want != f.preparedRecords {
		t.Fatalf("active revision %q has record bindings for %q", want, f.preparedRecords)
	} else if err != nil || v.Revision != want {
		t.Fatalf("visible revision = %q, %v, want %q", v.Revision, err, want)
	}
}

func TestSubmitResolvesFailedCommitReplyFromDatabase(t *testing.T) {
	for _, tc := range []struct {
		name      string
		committed bool
	}{
		{"committed", true},
		{"rolled back", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSubmitRecoveryFixture(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			f.db.Apply = func(_ context.Context, c *metadata.Catalog, install bool, expected string) error {
				if install || expected != f.base || c.Digest() != f.next {
					t.Fatal("wrong conditional publication")
				}
				if tc.committed {
					f.accepted = c.Digest()
				}
				cancel() // The caller disconnects before receiving the commit reply.
				return context.Canceled
			}
			rev, err := f.service.Submit(ctx, f.base, f.documents)
			if tc.committed {
				if err != nil || rev != f.next {
					t.Fatalf("confirmed save = %q, %v, want %q", rev, err, f.next)
				}
			} else if !errors.Is(err, context.Canceled) || rev != "" {
				t.Fatalf("rolled-back save = %q, %v", rev, err)
			}
			f.checkFiles(t, tc.committed)
			f.checkJournal(t, false)
			f.checkView(t, f.accepted)
		})
	}
}

func TestSubmitRecoversAfterPublicationDigestBecomesReadable(t *testing.T) {
	for _, tc := range []struct {
		name      string
		committed bool
		drift     bool
	}{
		{"committed", true, false},
		{"rolled back", false, false},
		{"unpublished operator edit", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSubmitRecoveryFixture(t)
			errReply, errRead := errors.New("publication reply lost"), errors.New("database unreachable")
			f.db.Apply = func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
				if tc.committed {
					f.accepted = c.Digest()
				}
				return errReply
			}
			f.db.Current = func(context.Context) (string, error) { return "", errRead }
			rev, err := f.service.Submit(t.Context(), f.base, f.documents)
			if err == nil || rev != "" {
				t.Fatalf("unknown commit returned %q, %v", rev, err)
			}
			f.db.Apply = func(context.Context, *metadata.Catalog, bool, string) error {
				t.Fatal("retried a write with an obsolete revision")
				return nil
			}
			// A GET cannot finish the Save. A retry while PostgreSQL is still down
			// must also leave every source and the pending journal untouched.
			f.checkView(t, "")
			if rev, err := f.service.Submit(t.Context(), f.base, f.documents); err == nil || rev != "" {
				t.Fatalf("retry during outage = %q, %v", rev, err)
			}
			f.checkFiles(t, false)
			f.checkJournal(t, true)

			if tc.drift {
				if err := os.WriteFile(filepath.Join(f.objectDir, "Manual.json"), []byte("{}"), 0660); err != nil {
					t.Fatal(err)
				}
			}
			f.db.Current = func(ctx context.Context) (string, error) { return f.accepted, ctx.Err() }
			// The separate stale request must never make a second database change.
			rev, err = f.service.Submit(t.Context(), newSaveRevision, f.documents)
			if err == nil || rev != "" {
				t.Fatalf("save with stale token returned %q, %v", rev, err)
			}
			f.checkFiles(t, tc.committed)
			if tc.drift {
				got, err := os.ReadFile(filepath.Join(f.objectDir, "Manual.json"))
				if err != nil || string(got) != "{}" {
					t.Fatal("overwrote the operator's unpublished change", err)
				}
				f.checkView(t, "")
				return
			}
			if !errors.Is(err, metadata.ErrRevisionConflict) {
				t.Errorf("stale request after recovery = %v, want revision conflict", err)
			}
			f.checkView(t, f.accepted)
			f.checkJournal(t, false)
		})
	}
}

func TestSubmitChecksDatabaseRevisionOnUnchangedCatalog(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	f.db.Apply = func(context.Context, *metadata.Catalog, bool, string) error {
		t.Fatal("attempted to republish an unchanged catalog")
		return nil
	}
	docs := map[string]json.RawMessage{"Lead": json.RawMessage("{}\n")}
	rev, err := f.service.Submit(t.Context(), f.base, docs)
	if err != nil || rev != f.base {
		t.Fatalf("unchanged save = %q, %v", rev, err)
	}
	f.accepted = f.next // A second publisher has advanced the database.
	if rev, err := f.service.Submit(t.Context(), f.base, docs); rev != "" || !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatalf("superseded unchanged save = %q, %v", rev, err)
	}
	f.checkFiles(t, false)
	f.checkJournal(t, false)
	f.checkView(t, "")
}

func TestSubmitDiscardsJournalAfterDefiniteDatabaseConflict(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	other, err := f.candidate(map[string]json.RawMessage{"External": json.RawMessage("{}")})
	if err != nil {
		t.Fatal(err)
	}
	f.db.Apply = func(context.Context, *metadata.Catalog, bool, string) error {
		f.accepted = other.Digest()
		return metadata.ErrRevisionConflict
	}
	if rev, err := f.service.Submit(t.Context(), f.base, f.documents); rev != "" || !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatalf("conflicting save = %q, %v", rev, err)
	}
	f.checkFiles(t, false)
	f.checkJournal(t, false)
	f.checkView(t, "") // The local files cannot reconstruct the other publication.
}

func (f *submitRecoveryFixture) candidate(objects map[string]json.RawMessage) (*metadata.Catalog, error) {
	return metadata.LoadObjects(resources.Factory(), os.DirFS(f.files.directory), objects)
}

func TestSheetImportCannotInferJobReceiptFromCatalogRevision(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	actor := access.Principal{SubjectID: records.NewID()}
	// Simulate a tentative job result followed by a lost commit reply.
	// Another writer may have published the same catalog without this job.
	f.db.PublishSheetImport = func(_ context.Context, c *metadata.Catalog, _ string, _ access.Principal, _ bulk.SheetJob) (jobs.Job, error) {
		f.accepted = c.Digest()
		return jobs.Job{ID: records.NewID(), SubjectID: actor.SubjectID}, context.Canceled
	}
	raw, err := json.Marshal(map[string]any{"object": "Lead", "input": "sheet", "batchSize": 1, "pages": 1, "rows": 1, "revision": f.next, "sha256": f.next})
	if err != nil {
		t.Fatal(err)
	}
	sheet := bulk.SheetJob{Object: "Lead", Request: jobs.Request{Payload: raw, Group: bulk.Group, Kind: bulk.ImportKind, SubjectID: actor.SubjectID, DedupKey: "worksheet"}, PageCount: 1}
	j, err := f.service.SubmitSheetImport(t.Context(), actor, f.base, f.documents, sheet)
	if !errors.Is(err, context.Canceled) || j.ID != "" {
		t.Fatal("unconfirmed import was acknowledged", j, err)
	}
	f.checkFiles(t, true)
	f.checkJournal(t, false)
	f.checkView(t, f.next)
}

func TestTranslationFilesSurviveAnotherLocaleAndRejectStaleWrites(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	user := access.Principal{SubjectID: records.NewID()}
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, expected string, p access.Principal, _ ...metadata.RetypeConfirmation) error {
		if p.SubjectID != user.SubjectID || expected != f.accepted {
			t.Fatal("wrong publication authority")
		}
		if got := next.ChangedSettings(f.service.Snapshot()); len(got) != 1 || got[0] != "localization" {
			t.Fatal(got)
		}
		f.accepted = next.Digest()
		return nil
	}
	submit := func(base, locale, value string) (string, error) {
		return f.service.SubmitTranslationsAs(t.Context(), user, base, nil, locale, map[string]string{"crm.cancel": value})
	}
	ru, err := submit(f.base, "ru", "Назад")
	if err != nil || ru == f.base {
		t.Fatal(err)
	}
	if _, err := submit(f.base, "en", "Back"); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal(err)
	}
	if _, err := submit(ru, "en", "Back"); err != nil {
		t.Fatal(err)
	}
	overrides := f.service.Snapshot().MessageOverrides()
	if overrides["ru"]["crm.cancel"] != "Назад" || overrides["en"]["crm.cancel"] != "Back" {
		t.Fatal(overrides)
	}
	if _, err := submit(f.accepted, "en", "{@crm.cancel}"); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal(err)
	}
}

func TestFieldDescriptionPublication(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	actor := access.Principal{SubjectID: records.NewID()}
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, _ string, _ access.Principal, _ ...metadata.RetypeConfirmation) error {
		f.accepted = next.Digest()
		return nil
	}
	overrides := func(flag string) map[string]json.RawMessage {
		return map[string]json.RawMessage{"Lead": json.RawMessage(`{"fields":{"title":{"type":"short_text","settings":{"description":"Line one\n{literal}","descriptionEnabled":` + flag + `}}}}`)}
	}
	if _, err := f.service.PreviewObjects(ctx, f.base, overrides(`"yes"`)); err == nil {
		t.Fatal("accepted invalid description switch")
	}
	if _, err := f.service.SubmitAs(ctx, actor, f.base, overrides("false")); err != nil {
		t.Fatal(err)
	}
	field, _, ok := f.service.Snapshot().RecordField("Lead", "title")
	if !ok || string(field.Settings["descriptionEnabled"]) != "false" || string(field.Settings["description"]) != `"Line one\n{literal}"` {
		t.Fatal(field)
	}
}
