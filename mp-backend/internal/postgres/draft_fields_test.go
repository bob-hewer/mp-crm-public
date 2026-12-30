package postgres

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
)

func TestCreationDefaultsAndDraftProjection(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
 "name":{"type":"short_text","settings":{"defaultValue":"New"}},
 "mail":{"type":"email","settings":{"defaultValue":"a@EXAMPLE.TEST"}},
 "price":{"type":"currency","settings":{"defaultValue":{"value":"3.25","currency":"RUB"}}},
 "qty":{"type":"integer","settings":{"required":true,"defaultValue":2}},
 "stage":{"type":"multi_enum","settings":{"options":["a","b"],"defaultValue":["a","a"]}},
 "locked":{"type":"boolean","settings":{"defaultValue":false}},
 "net":{"type":"expression","settings":{"expressionTemplate":{"source":"{priceValue} * {qty}"}}},
 "sum":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"items.net","aggregate":"sum"}}},
 "filtered":{"type":"rollup","settings":{"materialized":true,"calculation":{"path":"items.net","aggregate":"sum","filter":{"op":"and","args":[
  {"field":"stage","op":"contains","value":"a"},{"field":"qty","op":"gt","value":{"field":"parent.qty"}}]}}}},
 "address":{"type":"lookup","settings":{"calculation":{"path":"parent.mail"}}},
 "child":{"type":"short_text","settings":{"rules":{"visible":[{"field":"qty","op":"eq","value":2}]}}},
 "items":{"type":"relation_many"},"parent":{"type":"relation"}
 },"relations":{"parent":{"targets":["Proposal"]},"items":{"targets":["Proposal"],"inverseOf":"parent"}}}`)},
	})
	root := records.Node{ID: records.NewID(), Object: "Proposal"}
	item := records.Node{ID: records.NewID(), Object: "Proposal", Values: map[string]any{"parentId": root.ID, "qty": 3, "mail": nil}}
	related := []records.Node{item}
	projection, err := repo.ProjectDraft(ctx, p, root, related, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(projection.Preview) != 2 || len(projection.Issues) > 0 {
		t.Fatal(projection)
	}
	values := projection.Preview[0].Values
	if values["filtered"] != "9.75" {
		t.Fatal("filter missed matching draft member", values)
	}
	excluded := item
	excluded.Values = map[string]any{"parentId": root.ID, "qty": 2}
	changed, err := repo.ProjectDraft(ctx, p, root, []records.Node{excluded}, nil)
	if err != nil || len(changed.Preview) != 2 || changed.Preview[0].Values["filtered"] != "0" || changed.Preview[0].Values["sum"] != "6.5" {
		t.Fatal("unexpected filtered draft preview", changed, err)
	}
	if values["name"] != "New" || values["mail"] != "a@example.test" || values["qty"] != int64(2) || values["priceValue"] != "3.25" || values["priceCurrency"] != "RUB" || values["locked"] != false || !reflect.DeepEqual(values["stage"], []any{"a"}) || values["net"] != "6.5" || values["sum"] != "9.75" {
		t.Errorf("wrong projected defaults and calculations %+v", values)
	}
	line := projection.Preview[1].Values
	if _, set := line["mail"]; set || line["net"] != "9.75" || line["address"] != "a@example.test" {
		t.Errorf("wrong related preview %+v", line)
	}
	if v := projection.RuleStates["child"].Visible; v == nil || *v {
		t.Errorf("wrong rule state %+v", projection.RuleStates)
	}
	if len(root.Values) != 0 || len(item.Values) != 3 {
		t.Fatal("preview modified command")
	}
	if _, err := repo.Get(ctx, p, root.Object, root.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	saved, err := repo.Create(ctx, p, root.Object, records.Change{ID: root.ID, Related: related})
	if err != nil || saved.Values["mail"] != "a@example.test" || saved.Values["sum"] != "9.75" || saved.Values["filtered"] != "9.75" || saved.Values["name"] != "New" {
		t.Fatal(saved, err)
	}
	child, err := repo.Get(ctx, p, item.Object, item.ID)
	if err != nil || child.Values["mail"] != nil || child.Values["qty"] != int64(3) {
		t.Fatal(child, err)
	}
	edited, err := repo.Update(ctx, p, item.Object, item.ID, records.Change{Version: child.Version, Values: map[string]any{"name": "Edited"}})
	if err != nil || edited.Values["mail"] != nil || edited.Values["qty"] != int64(3) {
		t.Fatal(edited, err)
	}
	// A fresh identity cannot borrow a stored row's links. Save will
	// independently reject an identity collision. A versioned edit must
	// match the same row snapshot used to compute its result.
	other := records.Node{Object: item.Object, ID: item.ID}
	empty, err := repo.ProjectDraft(ctx, p, other, nil, nil)
	if err != nil || len(empty.Preview) != 1 || empty.Preview[0].Values["address"] != nil {
		t.Errorf("unexpected stored links: %+v %v", empty, err)
	}
	other.Version = child.Version
	if _, err := repo.ProjectDraft(ctx, p, other, nil, nil); !errors.Is(err, records.ErrVersionConflict) {
		t.Errorf("projected a stale record: %v", err)
	}
	other.Version = edited.Version
	stored, err := repo.ProjectDraft(ctx, p, other, nil, nil)
	if err != nil || len(stored.Preview) != 1 || stored.Preview[0].Values["address"] != "a@example.test" || stored.Preview[0].Values["mail"] != nil {
		t.Errorf("wrong persisted projection: %+v %v", stored, err)
	}
	d := &records.DraftView{ID: records.NewID(), Revision: 1}
	q := records.Query{Source: &records.QuerySource{Object: root.Object, ID: d.ID, DraftRevision: 1, Draft: d}, Filter: json.RawMessage(`{"field":"mail","op":"eq","value":{"source":"mail"}}`)}
	found, err := repo.Query(ctx, p, root.Object, q)
	if err != nil || len(found.Items) != 1 || found.Items[0].ID != root.ID {
		t.Fatal(found, err)
	}
	for _, patch := range []map[string]any{{"qty": nil}, {"priceCurrency": "USD"}} {
		if _, err = repo.Create(ctx, p, root.Object, records.Change{Values: patch}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted invalid %v: %v", patch, err)
		}
	}
}

func TestRelatedCreationAppliesPipelineAndInverse(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Contact.json": {Data: []byte(`{
			"fields":{"artists":{"type":"relation_many","settings":{"allowCreateRelation":true}}},
			"relations":{"artists":{"targets":["Artist"],"inverseOf":"contacts"}}}`)},
		"definition/objects/Artist.json": {Data: []byte(`{
			"fields":{"contacts":{"type":"relation_many","settings":{"required":true}},
				"genre":{"type":"short_text","settings":{"defaultValue":"Jazz"}},
				"code":{"type":"auto_number","settings":{"digits":1}},
				"stage":{"type":"enum","settings":{"options":["new","won","lost"]}}},
			"relations":{"contacts":{"targets":["Contact"]}},
			"settings":{"pipeline":{"field":"stage","stages":[{"key":"new","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
				"transitions":[{"from":"new","to":"won"},{"from":"new","to":"lost"}]}}}`)},
	})
	view, err := repo.RecordSchema(ctx, p, "Contact")
	if err != nil || view.Fields["artists"].InverseField != "contacts" {
		t.Fatal("expected the paired field on the contact card", view.Fields["artists"], err)
	}
	store := redis.NewDraftStore(draftredis.Client(t))
	svc := drafts.NewService(store, repo.WithDraftExpiry(store.DraftExpiry))
	d, err := svc.Open(ctx, p, "Contact", "")
	if err != nil {
		t.Fatal(err)
	}
	source := records.Ref{Object: "Contact", ID: d.ID}
	artist := func(name string) records.Node {
		return records.Node{Object: "Artist", ID: records.NewID(), Values: map[string]any{"name": name}}
	}
	first, second := artist("Trio"), artist("Quartet")
	links := []any{map[string]any{"id": first.ID}}
	d, err = svc.Patch(ctx, p, source, d.Revision, records.DraftPatch{
		Values: map[string]any{"name": "Agent", "artists": links}, Related: []records.Node{first},
	})
	if err != nil || len(d.Related) != 1 || len(d.Related[0].Values) != 1 || len(d.Preview) != 1 ||
		d.Preview[0].ID != first.ID || d.Preview[0].Values["code"] != "1" ||
		d.Preview[0].Values["stage"] != "new" || d.Preview[0].Values["genre"] != "Jazz" {
		t.Fatal("expected related defaults separately from draft input", d, err)
	}
	saved, err := svc.Save(ctx, p, source, d.Revision)
	if err != nil || len(saved.Values["artists"].([]any)) != 1 {
		t.Fatal(saved, err)
	}
	// The modal can preview its saved source before the graph is submitted.
	preview, err := svc.Open(ctx, p, "Artist", "")
	if err != nil {
		t.Fatal(err)
	}
	ref := records.Ref{Object: "Artist", ID: preview.ID}
	preview, err = svc.Patch(ctx, p, ref, preview.Revision, records.DraftPatch{Values: map[string]any{
		"contacts": []any{map[string]any{"id": source.ID}}, "name": "Quartet",
	}})
	if err != nil || len(preview.Preview) != 1 || preview.Preview[0].Values["stage"] != "new" {
		t.Fatal("missing initial stage on the related card", preview, err)
	}
	if err = svc.Discard(ctx, p, ref, preview.Revision); err != nil {
		t.Fatal(err)
	}
	// A saved source attaches another new record in one versioned graph.
	links = append(links, map[string]any{"id": second.ID})
	updated, err := repo.Update(ctx, p, source.Object, source.ID, records.Change{
		Version: saved.Version, Values: map[string]any{"artists": links}, Related: []records.Node{second},
	})
	if err != nil || len(updated.Values["artists"].([]any)) != 2 {
		t.Fatal(updated, err)
	}
	for id, code := range map[string]string{first.ID: "1", second.ID: "2"} {
		row, err := repo.Get(ctx, p, "Artist", id)
		if err != nil || row.Values["code"] != code || row.Values["stage"] != "new" || row.Values["genre"] != "Jazz" {
			t.Fatal("lost defaults on related creation", row, err)
		}
		contacts, _ := row.Values["contacts"].([]any)
		if len(contacts) != 1 || contacts[0].(map[string]any)["id"] != source.ID {
			t.Fatal("missing source contact", row)
		}
	}
}

func TestChecklistDefaultsAndUpdates(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Proposal.json": {Data: []byte(`{"fields":{"steps":{"type":"checklist","settings":{
 "defaultValue":[{"text":"Review","checked":false},{"text":"Review","checked":false},{"text":"Sign","checked":false}]
 }}}}`)},
	})
	schema, err := repo.RecordSchema(ctx, p, "Proposal")
	if err != nil {
		t.Fatal(err)
	}
	field := schema.Fields["steps"]
	attrs := map[string]string{}
	for _, attribute := range field.Attributes {
		attrs[attribute.Role] = attribute.Key
	}
	if field.Type != "checklist" || field.Component != "checklist" || !field.Multiple || !field.Create || !field.Update ||
		!reflect.DeepEqual(attrs, map[string]string{"text": "stepsText", "checked": "stepsChecked"}) {
		t.Fatalf("checklist schema: %+v", field)
	}
	steps := func(done bool) []any {
		return []any{
			map[string]any{"text": "Review", "checked": false},
			map[string]any{"text": "Review", "checked": done},
			map[string]any{"text": "Sign", "checked": false},
		}
	}
	draft := records.Node{ID: records.NewID(), Object: "Proposal", Values: map[string]any{"name": "Offer"}}
	preview, err := repo.ProjectDraft(ctx, p, draft, nil, nil)
	if err != nil || len(preview.Preview) != 1 || !reflect.DeepEqual(preview.Preview[0].Values["steps"], steps(false)) {
		t.Fatal(preview, err)
	}
	row, err := repo.Create(ctx, p, draft.Object, records.Change{ID: draft.ID, Values: draft.Values})
	if err != nil || !reflect.DeepEqual(row.Values["steps"], steps(false)) {
		t.Fatal(row, err)
	}
	for _, update := range []any{steps(true), steps(false), []any{}} {
		_, err = repo.Update(ctx, p, draft.Object, draft.ID, records.Change{Version: row.Version, Values: map[string]any{"steps": update}})
		if err != nil {
			t.Fatal(err)
		}
		row, err = repo.Get(ctx, p, draft.Object, draft.ID)
		if err != nil || !reflect.DeepEqual(row.Values["steps"], update) {
			t.Fatal(row, err)
		}
	}
}

func TestDraftPreviewRestrictsDefaultsAndDerivedValues(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
  "secret":{"type":"integer","settings":{"defaultValue":42}},
  "privateFormula":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"{count} * 3"}}},
  "publicFormula":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"{secret} * 2"}}},
  "conditional":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"IF({count} > 0, 5, {secret})"}}},
  "derived":{"type":"expression","settings":{"expressionTemplate":{"source":"{publicFormula} + 1"}}},
  "restricted":{"type":"integer","settings":{"defaultValue":100}},
  "net":{"type":"expression","settings":{"expressionTemplate":{"source":"{secret} + 1"}}},
  "label":{"type":"expression","settings":{"expressionTemplate":{"source":"Result {{ {net} * 3 }}"}}},
  "count":{"type":"integer","settings":{"defaultValue":2}},
  "total":{"type":"expression","settings":{"expressionTemplate":{"source":"{count} * 2"}}}
 }}`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	reader := discussionMember(t, repo, admin, "proposal.reader")
	role, err := repo.Create(ctx, admin, "Role", records.Change{Values: map[string]any{"key": "seller", "name": "Seller",
		"users": []any{map[string]any{"id": actor.SubjectID}, map[string]any{"id": reader.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	policy := records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"secret": metadata.AccessNone, "privateFormula": metadata.AccessNone}},
		{RoleID: role.ID, Action: "create", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"restricted": metadata.AccessNone}},
	}}
	if err := repo.publishACL(ctx, admin, "Proposal", policy); err != nil {
		t.Fatal(err)
	}
	view, err := repo.RecordSchema(ctx, actor, "Proposal")
	if _, leaked := view.Fields["privateFormula"]; err != nil || leaked || view.Fields["derived"].Program != nil ||
		view.Fields["publicFormula"].Create || view.Fields["publicFormula"].Calculated {
		t.Fatal("formula disclosure", err, view.Fields)
	}
	browser, err := repo.RecordSchema(ctx, reader, "Proposal")
	if err != nil {
		t.Fatal(err)
	}
	formula := browser.Fields["publicFormula"]
	if _, leaked := browser.Fields["privateFormula"]; leaked || !formula.Calculated || formula.Program != nil ||
		formula.Settings["formula"] != nil || formula.Create || formula.Update || browser.Fields["count"].Calculated ||
		!browser.Fields["derived"].Calculated || browser.Fields["derived"].Program != nil {
		t.Fatal("incorrect browser calculation hints", browser.Fields)
	}
	n := records.Node{Object: "Proposal", ID: records.NewID(), Values: map[string]any{"name": "Private"}}
	preview, err := repo.ProjectDraft(ctx, actor, n, nil, nil)
	if err != nil || len(preview.Preview) != 1 || len(preview.Issues) > 0 || !reflect.DeepEqual(preview.Preview[0].Values, map[string]any{"count": int64(2), "total": "4"}) {
		t.Fatalf("unsafe preview: %+v %v", preview, err)
	}
	if _, err := repo.Create(ctx, actor, n.Object, records.Change{ID: n.ID, Values: n.Values}); err != nil {
		t.Fatal(err)
	}
	row, err := repo.Get(ctx, admin, n.Object, n.ID)
	if err != nil || row.Values["restricted"] != nil || row.Values["secret"] != nil || row.Values["count"] != int64(2) || row.Values["privateFormula"] != int64(6) {
		t.Fatal(row, err)
	}
	change := records.Node{Object: n.Object, ID: n.ID, Version: row.Version, Values: map[string]any{"count": 4}}
	check, err := repo.ValidateEdits(ctx, admin, change, nil, nil)
	if err != nil || check.Version != row.Version || len(check.Preview) != 1 ||
		check.Preview[0].Values["privateFormula"] != int64(12) || check.Preview[0].Values["total"] != "8" {
		t.Fatal("saved record preview", check, err)
	}
	visible, err := repo.Get(ctx, actor, n.Object, n.ID)
	if _, leaked := visible.Values["privateFormula"]; err != nil || leaked || visible.Values["conditional"] != int64(5) ||
		visible.Values["count"] != int64(2) || visible.Version != row.Version {
		t.Fatal("hidden formula result", visible, err)
	}
}

func TestDraftPreviewReportsOnlyFailedCalculation(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Proposal.json": {Data: []byte(`{"fields":{
  "amount":{"type":"decimal"},
  "other":{"type":"integer","settings":{"formula":{"enabled":true,"expression":"1 + 1"}}},
  "mirror":{"type":"expression","settings":{"expressionTemplate":{"source":"{other}"}}},
  "square":{"type":"expression","settings":{"expressionTemplate":{"source":"{amount} * {amount}"}}}
 }}`)}})
	// Each input fits the record codec, but their product exceeds its limit.
	root := records.Node{Object: "Proposal", ID: records.NewID(), Values: map[string]any{"amount": strings.Repeat("9", 501)}}
	out, err := repo.ProjectDraft(t.Context(), p, root, nil, nil)
	want := []records.FieldError{{Object: root.Object, ID: root.ID, Field: "square", Code: "calculation_overflow", CausedBy: []records.IssueCause{{Object: root.Object, ID: root.ID, Field: "amount", Action: "create"}}}}
	if err != nil || !reflect.DeepEqual(out.Issues, want) || len(out.Preview) != 1 || !reflect.DeepEqual(out.Preview[0].Values, map[string]any{"other": int64(2), "mirror": int64(2)}) {
		t.Fatalf("preview = %+v, error %v", out, err)
	}
}

func TestDraftIndexedMemberDistinguishesHiddenFromMissing(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Artist.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"},"alias":{"type":"short_text"}},"relations":{"owner":{"targets":["User"]}}}`)},
		"definition/objects/Song.json": {Data: []byte(`{"fields":{
 "artists":{"type":"relation_many"},
 "firstAlias":{"type":"expression","settings":{"expressionTemplate":{"source":"{artists.0.alias}"}}},
 "secondAlias":{"type":"expression","settings":{"expressionTemplate":{"source":"{artists.1.alias}"}}},
 "missingAlias":{"type":"expression","settings":{"expressionTemplate":{"source":"{artists.2.alias}"}}}
 },"relations":{"artists":{"targets":["Artist"]}}}`)},
	})
	actor, role := costActor(t, r, admin)
	closed := fCreate(t, r.RecordRepository, admin, "Artist", map[string]any{"name": "A", "alias": "secret", "ownerId": admin.SubjectID})
	open := fCreate(t, r.RecordRepository, admin, "Artist", map[string]any{"name": "B", "alias": "visible", "ownerId": actor.SubjectID})
	if err := r.publishACL(ctx, admin, "Artist", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{
		{RoleID: role, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"alias": metadata.AccessOwn}},
		{RoleID: role, Action: "relate", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	if err := r.publishACL(ctx, admin, "Song", records.ObjectACL{Grants: []records.RoleGrant{
		{RoleID: role, Action: "read", Scope: "all"}, {RoleID: role, Action: "create", Scope: "all"}, {RoleID: role, Action: "relate", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	links := []any{map[string]any{"id": closed.ID}, map[string]any{"id": open.ID}}
	node := records.Node{Object: "Song", ID: records.NewID(), Values: map[string]any{"name": "song", "artists": links}}
	for _, visible := range []string{"secondAlias", "firstAlias"} {
		draft, err := r.ProjectDraft(ctx, actor, node, nil, nil)
		want := map[string]any{visible: "visible", "missingAlias": nil}
		if err != nil || len(draft.Issues) != 0 || len(draft.Preview) != 1 || !reflect.DeepEqual(draft.Preview[0].Values, want) {
			t.Fatalf("want %v, got %+v, %v", want, draft, err)
		}
		links[0], links[1] = links[1], links[0]
	}
}
