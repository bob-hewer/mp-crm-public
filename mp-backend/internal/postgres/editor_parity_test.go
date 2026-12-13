package postgres

import (
	"errors"
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestEditorVersionAndUniqueParity(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"code","unique":true}]}},"fields":{"code":{"type":"short_text"}}}`)}})
	a := fCreate(t, r, p, "Batch", map[string]any{"name": "old", "code": "A"})
	fCreate(t, r, p, "Batch", map[string]any{"name": "other", "code": "B"})
	for _, tc := range []struct {
		name    string
		version int64
		code    string
	}{{"version before uniqueness", a.Version + 1, "B"}, {"unique", a.Version, "B"}} {
		t.Run(tc.name, func(t *testing.T) {
			values := map[string]any{"name": "edited", "code": tc.code}
			_, preview := r.ValidateEdits(ctx, p, records.Node{Object: "Batch", ID: a.ID, Version: tc.version, Values: values}, nil, nil)
			_, write := r.Update(ctx, p, "Batch", a.ID, records.Change{Version: tc.version, Values: values})
			if tc.version != a.Version {
				if !errors.Is(preview, records.ErrVersionConflict) || !errors.Is(write, records.ErrVersionConflict) {
					t.Fatal(preview, write)
				}
			} else {
				expectDynamicIssue(t, preview, "code", "unique")
				expectDynamicIssue(t, write, "code", "unique")
			}
			if got, err := r.Get(ctx, p, "Batch", a.ID); err != nil || got.Version != a.Version || got.Values["name"] != "old" {
				t.Fatal(got, err)
			}
		})
	}
}

func TestEditorMembershipPrivateParticipants(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"]}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{}`)},
	})
	r := repo.RecordRepository
	actor := discussionMember(t, repo, admin, "reviewer@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Editor", "key": "editor", "users": []any{map[string]any{"id": actor.SubjectID}}})
	for obj, grants := range map[string][]records.RoleGrant{
		"Box":  {{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}, {RoleID: role.ID, Action: "relate", Scope: "all"}},
		"Item": {{RoleID: role.ID, Action: "create", Scope: "all"}, {RoleID: role.ID, Action: "read", Scope: "own"}},
	} {
		if err := repo.publishACL(ctx, admin, obj, records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	hidden := fCreate(t, r, admin, "Item", map[string]any{"name": "private"})
	old := fCreate(t, r, actor, "Item", map[string]any{"name": "old"})
	next := fCreate(t, r, actor, "Item", map[string]any{"name": "next"})
	box := fCreate(t, r, admin, "Box", map[string]any{"name": "box", "items": []any{map[string]any{"id": hidden.ID}, map[string]any{"id": old.ID}}})
	ref := records.Ref{Object: "Box", ID: box.ID}
	edit := func(id string, add bool) records.MembershipEdit {
		return records.MembershipEdit{Anchor: ref, Field: "items", Target: records.Ref{Object: "Item", ID: id}, Add: add}
	}
	for _, tc := range []struct {
		name    string
		version int64
		edits   []records.MembershipEdit
		want    error
	}{
		{"version", box.Version + 1, []records.MembershipEdit{edit(old.ID, false)}, records.ErrVersionConflict},
		{"one hidden removal", box.Version, []records.MembershipEdit{edit(old.ID, false), edit(hidden.ID, false), edit(next.ID, true)}, records.ErrNotFound},
		{"hidden retained addition", box.Version, []records.MembershipEdit{edit(hidden.ID, true)}, records.ErrNotFound},
		{"duplicate", box.Version, []records.MembershipEdit{edit(next.ID, false), edit(next.ID, true)}, records.ErrInvalid},
		{"empty", box.Version, nil, records.ErrInvalid},
		{"above limit", box.Version, make([]records.MembershipEdit, maxGraphReferences+1), records.ErrInvalid},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, preview := r.CheckMembership(ctx, actor, ref, tc.version, tc.edits)
			_, save := r.ApplyMembership(ctx, actor, ref, tc.version, tc.edits)
			if !errors.Is(preview, tc.want) || !errors.Is(save, tc.want) {
				t.Fatal(preview, save)
			}
			current, err := r.Get(ctx, admin, "Box", box.ID)
			if err != nil || current.Version != box.Version || !reflect.DeepEqual(current.Values["items"], box.Values["items"]) {
				t.Fatal(current, err)
			}
		})
	}
	edits := []records.MembershipEdit{edit(old.ID, false), edit(next.ID, true)}
	if _, err := r.CheckMembership(ctx, actor, ref, box.Version, edits); err != nil {
		t.Fatal(err)
	}
	if _, err := r.ApplyMembership(ctx, actor, ref, box.Version, edits); err != nil {
		t.Fatal(err)
	}
	current, err := r.Get(ctx, admin, "Box", box.ID)
	if err != nil || current.Version != box.Version+1 || len(current.Values["items"].([]any)) != 2 {
		t.Fatal(current, err)
	}
}

func TestEditorMembershipChecksProjectedRules(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"reason":{"type":"short_text","settings":{"rules":{"required":[{"expr":"COUNT({items})","op":"gt","value":"0"}]}}},"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"]}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{}`)},
	})
	item := fCreate(t, r, p, "Item", map[string]any{"name": "item"})
	box := fCreate(t, r, p, "Box", map[string]any{"name": "box"})
	ref := records.Ref{Object: "Box", ID: box.ID}
	edits := []records.MembershipEdit{{Anchor: ref, Field: "items", Target: records.Ref{Object: "Item", ID: item.ID}, Add: true}}
	_, preview := r.CheckMembership(ctx, p, ref, box.Version, edits)
	_, write := r.ApplyMembership(ctx, p, ref, box.Version, edits)
	expectDynamicIssue(t, preview, "reason", "required")
	expectDynamicIssue(t, write, "reason", "required")
	box, err := r.Update(ctx, p, "Box", box.ID, records.Change{Version: box.Version, Values: map[string]any{"reason": "accepted"}})
	if err != nil {
		t.Fatal(err)
	}
	result, err := r.CheckMembership(ctx, p, ref, box.Version, edits)
	if err != nil || result.RuleStates["reason"].Required == nil || !*result.RuleStates["reason"].Required {
		t.Fatal(result, err)
	}
	written, err := r.ApplyMembership(ctx, p, ref, box.Version, edits)
	if err != nil || written.Version != box.Version+1 || len(written.Values["items"].([]any)) != 1 {
		t.Fatal(written, err)
	}
	edits[0].Add = false
	result, err = r.CheckMembership(ctx, p, ref, written.Version, edits)
	if err != nil || result.RuleStates["reason"].Required == nil || *result.RuleStates["reason"].Required {
		t.Fatal(result, err)
	}
}

func TestEditorDeltaUniqueInverse(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"items":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"box"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"settings":{"indexes":{"groups":[{"id":1,"fields":["box","name"],"unique":true}]}},"fields":{"box":{"type":"relation"}},"relations":{"box":{"targets":["Box"]}}}`)},
	})
	box := fCreate(t, r, p, "Box", map[string]any{"name": "box"})
	fCreate(t, r, p, "Item", map[string]any{"name": "dup", "boxId": box.ID})
	other := fCreate(t, r, p, "Item", map[string]any{"name": "dup"})
	box, err := r.Get(ctx, p, "Box", box.ID)
	if err != nil {
		t.Fatal(err)
	}
	ref := records.Ref{Object: "Box", ID: box.ID}
	edits := []records.MembershipEdit{{Anchor: ref, Field: "items", Target: records.Ref{Object: "Item", ID: other.ID}, Add: true}}
	_, preview := r.CheckMembership(ctx, p, ref, box.Version, edits)
	_, write := r.ApplyMembership(ctx, p, ref, box.Version, edits)
	expectDynamicIssue(t, preview, "items", "unique")
	expectDynamicIssue(t, write, "items", "unique")
}

func TestEditorCannotValidateInvisibleRecord(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"note":{"type":"short_text"},"next":{"type":"relation"}},"relations":{"next":{"targets":["Batch"]}}}`)}})
	actor := discussionMember(t, repo, admin, "reviewer@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Editor", "key": "editor", "users": []any{map[string]any{"id": actor.SubjectID}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "create", Scope: "all"}, {RoleID: role.ID, Action: "read", Scope: "own"}, {RoleID: role.ID, Action: "update", Scope: "all"}, {RoleID: role.ID, Action: "relate", Scope: "all"}}
	if err := repo.publishACL(ctx, admin, "Batch", records.ObjectACL{Grants: grants}); err != nil {
		t.Fatal(err)
	}
	hidden := fCreate(t, repo, admin, "Batch", map[string]any{"name": "private"})
	if _, err := repo.Get(ctx, actor, "Batch", hidden.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	values := map[string]any{"note": "new"}
	node := records.Node{Object: "Batch", ID: hidden.ID, Version: hidden.Version, Values: values}
	_, save := repo.Update(ctx, actor, "Batch", hidden.ID, records.Change{Version: hidden.Version, Values: values})
	if !errors.Is(save, records.ErrNotFound) {
		t.Fatalf("save to hidden root returned %v", save)
	}
	for _, version := range []int64{hidden.Version, hidden.Version + 1} {
		node.Version = version
		for _, selected := range []map[records.Ref]map[string]any{nil, {{Object: node.Object, ID: node.ID}: values}} {
			if _, err := repo.ValidateEdits(ctx, actor, node, nil, selected); !errors.Is(err, records.ErrNotFound) {
				t.Errorf("validation of hidden root with version %d (partial %t) returned %v", version, selected != nil, err)
			}
		}
	}
	visible := fCreate(t, repo, actor, "Batch", map[string]any{"name": "visible"})
	node = records.Node{Object: "Batch", ID: visible.ID, Version: visible.Version, Values: map[string]any{"nextId": hidden.ID}}
	related := []records.Node{{Object: "Batch", ID: hidden.ID, Version: hidden.Version + 1, Values: map[string]any{"name": "new"}}}
	if _, err := repo.ValidateEdits(ctx, actor, node, related, nil); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
}

func TestEditorDeltaLastRequiredMember(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Box.json":  {Data: []byte(`{"fields":{"items":{"type":"relation_many","settings":{"required":true}}},"relations":{"items":{"targets":["Item"]}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{}`)},
	})
	item := fCreate(t, r, p, "Item", map[string]any{"name": "item"})
	replacement := fCreate(t, r, p, "Item", map[string]any{"name": "replacement"})
	box := fCreate(t, r, p, "Box", map[string]any{"name": "box", "items": []any{map[string]any{"id": item.ID}}})
	ref := records.Ref{Object: "Box", ID: box.ID}
	edits := []records.MembershipEdit{{Anchor: ref, Field: "items", Target: records.Ref{Object: "Item", ID: item.ID}}, {Anchor: ref, Field: "items", Target: records.Ref{Object: "Item", ID: replacement.ID}, Add: true}}
	_, preview := r.CheckMembership(ctx, p, ref, box.Version, edits[:1])
	_, write := r.ApplyMembership(ctx, p, ref, box.Version, edits[:1])
	expectDynamicIssue(t, preview, "items", "required")
	expectDynamicIssue(t, write, "items", "required")
	if _, err := r.CheckMembership(ctx, p, ref, box.Version, edits); err != nil {
		t.Fatal(err)
	}
	if _, err := r.ApplyMembership(ctx, p, ref, box.Version, edits); err != nil {
		t.Fatal(err)
	}
}
