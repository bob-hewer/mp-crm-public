package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

func TestCustomIntegerBoundsApplyToRecordWrites(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{
		"definition/field-types/custom_int.json": {Data: []byte(`{
			"attributes":[{"role":"value","kind":"integer","storage":"column","suffix":""}],
			"settings":{"min":{"kind":"decimalBound"},"max":{"kind":"decimalBound"}}
		}`)},
		"definition/objects/Cost.json": {Data: []byte(`{"fields":{
			"quoted":{"type":"custom_int","settings":{"min":"1","max":"5"}},
			"numeric":{"type":"custom_int","settings":{"min":1,"max":5}},
			"wide":{"type":"custom_int","settings":{"min":"-9007199254740990","max":"9007199254740990"}},
			"fractional":{"type":"custom_int","settings":{"min":"1.00000000000000001","max":"4.99999999999999999"}}
		}}`)},
	})
	ctx := t.Context()
	for _, tc := range []struct {
		field       string
		first, last int64
	}{
		{"quoted", 1, 5},
		{"numeric", 1, 5},
		{"wide", -9007199254740990, 9007199254740990},
		{"fractional", 2, 4},
	} {
		t.Run(tc.field, func(t *testing.T) {
			checkIssue := func(err error, code string) {
				t.Helper()
				issues := records.ValidationIssues(err)
				if len(issues) != 1 || issues[0].Field != tc.field || issues[0].Code != code {
					t.Errorf("expected %s issue, got %+v, %v", code, issues, err)
				}
			}
			_, err := repo.Create(ctx, admin, "Cost", records.Change{Values: map[string]any{"name": "invalid", tc.field: tc.first - 1}})
			checkIssue(err, "min")
			row, err := repo.Create(ctx, admin, "Cost", records.Change{Values: map[string]any{"name": tc.field, tc.field: tc.first}})
			if err != nil {
				t.Fatal(err)
			}
			row, err = repo.Update(ctx, admin, "Cost", row.ID, records.Change{Version: row.Version, Values: map[string]any{tc.field: tc.last}})
			if err != nil {
				t.Fatal(err)
			}
			_, err = repo.Update(ctx, admin, "Cost", row.ID, records.Change{Version: row.Version, Values: map[string]any{tc.field: tc.last + 1}})
			checkIssue(err, "max")
			saved, err := repo.Get(ctx, admin, "Cost", row.ID)
			if err != nil || saved.Version != row.Version || saved.Values[tc.field] != tc.last {
				t.Fatalf("rejected update changed the record: %+v, %v", saved, err)
			}
			cleared, err := repo.Update(ctx, admin, "Cost", row.ID, records.Change{Version: row.Version, Values: map[string]any{tc.field: nil}})
			if err != nil || cleared.Values[tc.field] != nil {
				t.Fatalf("failed to clear optional field: %+v, %v", cleared, err)
			}
		})
	}
}

func TestInverseReplacementReleasesOccupiedUniqueFKBeforeNewRows(t *testing.T) {
	f, _, admin := recordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"contents":{"type":"relation_many"}},"relations":{"contents":{"targets":["Item"],"inverseOf":"container"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"container","unique":true}]}},"fields":{"container":{"type":"relation"}},"relations":{"container":{"targets":["Container"]}}}`)}})
	ctx := t.Context()
	add := func(obj string, values map[string]any) records.Row {
		t.Helper()
		r, err := f.Create(ctx, admin, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	parent := add("Container", map[string]any{"name": "old"})
	old := add("Item", map[string]any{"name": "previous", "containerId": parent.ID})
	parent, err := f.Get(ctx, admin, "Container", parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	// An unaddressed owner must never lose its FK just because its target is unique.
	refused := records.NewID()
	_, err = f.Create(ctx, admin, "Item", records.Change{ID: refused, Values: map[string]any{"name": "unrequested displacement", "containerId": parent.ID}})
	var fe *records.FieldError
	if !errors.As(err, &fe) || fe.Object != "Item" || fe.ID != refused || fe.Field != "container" || fe.Code != "relation_occupied" {
		t.Errorf("unique FK occupation lacks submitted address: %v", err)
	}
	fresh := records.NewID()
	command := records.Change{Version: parent.Version, Values: map[string]any{"contents": []any{map[string]any{"id": fresh}}}, Related: []records.Node{{Object: "Item", ID: fresh, Values: map[string]any{"name": "replacement"}}}}
	result, err := f.Update(ctx, admin, "Container", parent.ID, command)
	if err != nil || result.Version != parent.Version+1 {
		t.Fatalf("explicit inverse replacement failed: %v", err)
	}
	previous, err := f.Get(ctx, admin, "Item", old.ID)
	if err != nil || previous.Values["containerId"] != nil || previous.Version != old.Version+1 {
		t.Fatal(previous, err)
	}
	next, err := f.Get(ctx, admin, "Item", fresh)
	if err != nil || next.Values["containerId"] != parent.ID || next.Version != 1 {
		t.Fatal(next, err)
	}
	if _, err = f.Update(ctx, admin, "Container", parent.ID, command); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale re-execution", err)
	}
}

func TestOccupiedInverseTargetIsNotReparentedWithoutAnExplicitRelease(t *testing.T) {
	f, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"entries":{"type":"relation_many"}},"relations":{"entries":{"targets":["Item"],"inverseOf":"box"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"fields":{"box":{"type":"relation"}},"relations":{"box":{"targets":["Box"]}}}`)}})
	ctx := t.Context()
	makeRow := func(obj string, values map[string]any) records.Row {
		t.Helper()
		row, err := f.Create(ctx, p, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	a := makeRow("Box", map[string]any{"name": "a"})
	b := makeRow("Box", map[string]any{"name": "b"})
	child := makeRow("Item", map[string]any{"name": "child", "boxId": a.ID})
	_, err := f.ChangeLink(ctx, p, "Box", b.ID, "entries", records.Ref{Object: "Item", ID: child.ID}, true, b.Version)
	var fe *records.FieldError
	if !errors.As(err, &fe) || fe.Object != "Box" || fe.ID != b.ID || fe.Field != "entries" || fe.Code != "relation_occupied" {
		t.Fatal("implicit move not rejected on submitted endpoint", err)
	}
	saved, err := f.Get(ctx, p, "Item", child.ID)
	if err != nil || saved.Values["boxId"] != a.ID || saved.Version != child.Version {
		t.Fatal("implicit move changed child", saved, err)
	}
}

func TestRequiredChecksOnlyNewAndTouchedEndpoints(t *testing.T) {
	files := fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"must":{"type":"relation_many"},"next":{"type":"relation"}},"relations":{"must":{"targets":["Note"]},"next":{"targets":["Note"]}}}`)}}
	f, _, p := aclRecordFixture(t, files)
	ctx := t.Context()
	add := func(values map[string]any) records.Row {
		t.Helper()
		r, err := f.Create(ctx, p, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	a := add(map[string]any{"name": "target"})
	b := add(map[string]any{"name": "legacy null", "nextId": a.ID})
	files["definition/objects/Note.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"must":{"type":"relation_many","settings":{"required":true}},"next":{"type":"relation"}},"relations":{"must":{"targets":["Note"]},"next":{"targets":["Note"]}}}`)}
	next, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	if err = f.service.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	f.catalog = next
	f.service.PrepareRecordModel(next)
	b, err = f.Update(ctx, p, "Note", b.ID, records.Change{Version: b.Version, Values: map[string]any{"name": "still editable"}})
	if err != nil {
		t.Fatal("old unrelated missing relation blocked scalar PATCH", err)
	}
	if _, err = f.Update(ctx, p, "Note", b.ID, records.Change{Version: b.Version, Values: map[string]any{"must": []any{}}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("explicit empty -> empty on required field accepted", err)
	}
	if _, err = f.ChangeLink(ctx, p, "Note", b.ID, "must", records.Ref{Object: "Note", ID: a.ID}, false, b.Version); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("explicit no-op clearing empty required endpoint accepted", err)
	}
	if err = f.Delete(ctx, p, "Note", a.ID, a.Version); err != nil {
		t.Fatal("delete tested unrelated historical missing field on incident row", err)
	}
	if _, err = f.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "new"}}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("new row missing required relation accepted", err)
	}
}

func TestExplicitSwapThroughTwoSubmittedInverseEndpoints(t *testing.T) {
	f, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"next":{"type":"relation"},"items":{"type":"relation_many"}},"relations":{"next":{"targets":["Box"]},"items":{"targets":["Item"],"inverseOf":"box"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"box","unique":true}]}},"fields":{"box":{"type":"relation","settings":{"required":true}}},"relations":{"box":{"targets":["Box"]}}}`)}})
	ctx := t.Context()
	root, err := f.Create(ctx, p, "Box", records.Change{Values: map[string]any{"name": "first"}})
	if err != nil {
		t.Fatal(err)
	}
	old, err := f.Create(ctx, p, "Item", records.Change{Values: map[string]any{"name": "old", "boxId": root.ID}})
	if err != nil {
		t.Fatal(err)
	}
	root, err = f.Get(ctx, p, "Box", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	newer, target := records.NewID(), records.NewID()
	refs := func(id string) []any { return []any{map[string]any{"id": id}} }
	cmd := records.Change{Version: root.Version, Values: map[string]any{"nextId": target, "items": refs(newer)}, Related: []records.Node{
		{Object: "Box", ID: target, Values: map[string]any{"name": "next", "items": refs(old.ID)}},
		{Object: "Item", ID: newer, Values: map[string]any{"name": "new"}},
	}}
	_, err = f.Update(ctx, p, "Box", root.ID, cmd)
	if err != nil {
		t.Fatal("valid move with required FK failed", err)
	}
	for id, box := range map[string]string{old.ID: target, newer: root.ID} {
		item, err := f.Get(ctx, p, "Item", id)
		if err != nil || item.Values["boxId"] != box {
			t.Fatal(item, err)
		}
	}
}

func TestGraphConnectivityUsesVisibleStoredLinksAndFinalPathsForDrafts(t *testing.T) {
	f, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Tree.json": {Data: []byte(`{"fields":{"next":{"type":"relation"}},"relations":{"next":{"targets":["Tree"]}}}`)}})
	ctx := t.Context()
	childID := records.NewID()
	root, err := f.Create(ctx, p, "Tree", records.Change{Values: map[string]any{"name": "root", "nextId": childID}, Related: []records.Node{{Object: "Tree", ID: childID, Values: map[string]any{"name": "child"}}}})
	if err != nil {
		t.Fatal(err)
	}
	root, err = f.Update(ctx, p, "Tree", root.ID, records.Change{Version: root.Version, Related: []records.Node{{Object: "Tree", ID: childID, Version: 1, Values: map[string]any{"name": "edit"}}}})
	if err != nil || root.Version != 1 {
		t.Fatalf("existing link not submitted twice: %#v %v", root, err)
	}
	child, err := f.Get(ctx, p, "Tree", childID)
	if err != nil || child.Version != 2 || child.Values["name"] != "edit" {
		t.Fatal(child, err)
	}
	draft := records.NewID()
	_, err = f.Update(ctx, p, "Tree", root.ID, records.Change{Version: root.Version, Values: map[string]any{"nextId": nil}, Related: []records.Node{
		{Object: "Tree", ID: childID, Version: 2, Values: map[string]any{"nextId": draft}}, {Object: "Tree", ID: draft, Values: map[string]any{"name": "unreachable in final graph"}},
	}})
	if !errors.Is(err, records.ErrInvalid) {
		t.Fatal("old removed edge allowed unreachable draft", err)
	}
	if _, err = f.Get(ctx, p, "Tree", draft); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("orphan persisted", err)
	}
}

func TestGraphSwapsExistingUniqueScalarValuesAndAddressesConflictingChild(t *testing.T) {
	f, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"code","unique":true}]}},"fields":{"code":{"type":"short_text"},"next":{"type":"relation"}},"relations":{"next":{"targets":["Batch"]}}}`)}})
	ctx := t.Context()
	childID := records.NewID()
	root, err := f.Create(ctx, p, "Batch", records.Change{Values: map[string]any{"name": "root", "code": "A", "nextId": childID}, Related: []records.Node{{Object: "Batch", ID: childID, Values: map[string]any{"name": "child", "code": "B"}}}})
	if err != nil {
		t.Fatal(err)
	}
	third, err := f.Create(ctx, p, "Batch", records.Change{Values: map[string]any{"name": "unrelated", "code": "C"}})
	if err != nil {
		t.Fatal(err)
	}
	command := func(rootV, childV int64, a, b string) records.Change {
		return records.Change{Version: rootV, Values: map[string]any{"code": a}, Related: []records.Node{{Object: "Batch", ID: childID, Version: childV, Values: map[string]any{"code": b}}}}
	}
	root, err = f.Update(ctx, p, "Batch", root.ID, command(1, 1, "B", "A"))
	if err != nil || root.Values["code"] != "B" {
		t.Fatal("swap rejected", err)
	}
	_, err = f.Update(ctx, p, "Batch", root.ID, command(2, 2, "new", "C"))
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].ID != childID || issues[0].Object != "Batch" || issues[0].Field != "code" || issues[0].Code != "unique" {
		t.Fatal("constraint address", issues, err)
	}
	for id, code := range map[string]string{root.ID: "B", childID: "A", third.ID: "C"} {
		r, err := f.Get(ctx, p, "Batch", id)
		if err != nil || r.Values["code"] != code {
			t.Fatal(r, err)
		}
	}
}

func TestGraphSwapsUniqueFKsThroughExistingInverseEndpoints(t *testing.T) {
	f, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"peer":{"type":"relation"},"items":{"type":"relation_many"}},"relations":{"peer":{"targets":["Box"]},"items":{"targets":["Item"],"inverseOf":"box"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"box","unique":true}]}},"fields":{"box":{"type":"relation","settings":{"required":true}}},"relations":{"box":{"targets":["Box"]}}}`)}})
	ctx := t.Context()
	a, b, one, two := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	refs := func(id string) []any { return []any{map[string]any{"id": id}} }
	_, err := f.Create(ctx, p, "Box", records.Change{ID: a, Values: map[string]any{"name": "A", "peerId": b, "items": refs(one)}, Related: []records.Node{
		{Object: "Box", ID: b, Values: map[string]any{"name": "B", "items": refs(two)}}, {Object: "Item", ID: one, Values: map[string]any{"name": "one"}}, {Object: "Item", ID: two, Values: map[string]any{"name": "two"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	cmd := records.Change{Version: 1, Values: map[string]any{"items": refs(two)}, Related: []records.Node{{Object: "Box", ID: b, Version: 1, Values: map[string]any{"items": refs(one)}}}}
	_, err = f.Update(ctx, p, "Box", a, cmd)
	if err != nil {
		t.Fatal(err)
	}
	for child, box := range map[string]string{one: b, two: a} {
		r, err := f.Get(ctx, p, "Item", child)
		if err != nil || r.Values["boxId"] != box || r.Version != 2 {
			t.Fatal(r, err)
		}
	}
	cmd.Version = 2 // still stale on the explicitly tracked peer.
	if _, err = f.Update(ctx, p, "Box", a, cmd); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale peer", err)
	}
}

func TestInverseReplacementAddressesRequiredFieldOnlyWhenVisible(t *testing.T) {
	f, pool, p := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Container.json": {Data: []byte(`{"fields":{"contents":{"type":"relation_many"}},"relations":{"contents":{"targets":["Item"],"inverseOf":"container"}}}`)},
		"definition/objects/Item.json":      {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"container","unique":true}]}},"fields":{"container":{"type":"relation","settings":{"required":true}}},"relations":{"container":{"targets":["Container"]}}}`)}})
	ctx := t.Context()
	old := records.NewID()
	parent, err := f.Create(ctx, p, "Container", records.Change{Values: map[string]any{"name": "old", "contents": []any{map[string]any{"id": old}}}, Related: []records.Node{{Object: "Item", ID: old, Values: map[string]any{"name": "old item"}}}})
	if err != nil {
		t.Fatal(err)
	}
	clear := records.Change{Version: 1, Values: map[string]any{"contents": []any{}}}
	_, err = f.Update(ctx, p, "Container", parent.ID, clear)
	issues := records.ValidationIssues(err)
	if len(issues) != 1 || issues[0].ID != old || issues[0].Object != "Item" || issues[0].Field != "container" || issues[0].Code != "required" {
		t.Fatal("missing changed inverse endpoint", issues, err)
	}
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "writer", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role, err := f.Create(ctx, p, "Role", records.Change{Values: map[string]any{"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": actor.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	for _, object := range []string{"Container", "Item"} {
		policy := records.ObjectACL{}
		for _, action := range []string{"read", "update", "relate"} {
			g := records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"}
			if action == "read" && object == "Item" {
				g.AttributeAccess = map[string]metadata.AccessLevel{"containerId": metadata.AccessNone, "containerName": metadata.AccessNone}
			}
			policy.Grants = append(policy.Grants, g)
		}
		if err = f.publishACL(ctx, p, object, policy); err != nil {
			t.Fatal(err)
		}
	}
	// The hidden physical endpoint now blocks the write before required-field validation.
	_, err = f.Update(ctx, actor, "Container", parent.ID, clear)
	if !errors.Is(err, records.ErrForbidden) || len(records.ValidationIssues(err)) != 0 {
		t.Fatal("hidden field disclosed through incident record", err)
	}
	r, err := f.Get(ctx, p, "Item", old)
	if err != nil || r.Version != 1 || r.Values["containerId"] != parent.ID {
		t.Fatal(r, err)
	}
}

func TestGraphIncrementalEditsReleaseOnlyAddressedInverseMembership(t *testing.T) {
	f, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"next":{"type":"relation"},"items":{"type":"relation_many"}},"relations":{"next":{"targets":["Box"]},"items":{"targets":["Item"],"inverseOf":"box"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"fields":{"box":{"type":"relation"}},"relations":{"box":{"targets":["Box"]}}}`)}})
	ctx := t.Context()
	a, b, one, keep := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	_, err := f.Create(ctx, p, "Box", records.Change{ID: a, Values: map[string]any{"name": "old", "nextId": b, "items": []any{map[string]any{"id": one}, map[string]any{"id": keep}}}, Related: []records.Node{
		{Object: "Box", ID: b, Values: map[string]any{"name": "new parent"}}, {Object: "Item", ID: one, Values: map[string]any{"name": "moves"}}, {Object: "Item", ID: keep, Values: map[string]any{"name": "stays"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	g, err := records.NewGraph(f.snapshot(), "Box", records.Row{ID: a, Version: 1})
	if err != nil {
		t.Fatal(err)
	}
	other, err := g.Track("Box", records.Row{ID: b, Version: 1})
	if err != nil {
		t.Fatal(err)
	}
	old := g.Root().Ref()
	child := records.Ref{Object: "Item", ID: one}
	for _, e := range []records.MembershipEdit{{Anchor: old, Field: "items", Target: child}, {Anchor: other.Ref(), Field: "items", Target: child, Add: true}} {
		if err = g.EditMembership(e.Anchor, e.Field, e.Target, e.Add); err != nil {
			t.Fatal(err)
		}
	}
	newItem, err := g.Draft("Item")
	if err != nil {
		t.Fatal(err)
	}
	if err = newItem.Assign(map[string]any{"name": "draft"}); err != nil {
		t.Fatal(err)
	}
	if err = g.EditMembership(old, "items", newItem.Ref(), true); err != nil {
		t.Fatal(err)
	}
	if err = g.Save(ctx, p, f); err != nil {
		t.Fatal("explicit deltas not applied", err)
	}
	for item, box := range map[string]string{one: b, keep: a, newItem.Ref().ID: a} {
		r, err := f.Get(ctx, p, "Item", item)
		if err != nil || r.Values["boxId"] != box {
			t.Fatal("single-member edit replaced unrelated members", r, err)
		}
	}
}
