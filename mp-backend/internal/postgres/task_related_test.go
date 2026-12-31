package postgres

import (
	"errors"
	"slices"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestTaskRelatedMembership(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, nil)
	const field = "relatedTasks"
	type values = map[string]any
	create := func(name string) records.Row {
		t.Helper()
		return fCreate(t, repo, admin, "Task", values{"name": name})
	}
	check := func(id string, version int64, want ...string) {
		t.Helper()
		row, err := repo.Get(ctx, admin, "Task", id)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, member := range row.Values[field].([]any) {
			got = append(got, member.(values)["id"].(string))
		}
		if row.Version != version || !slices.Equal(got, want) {
			t.Fatalf("task %s version %d peers %v, want version %d peers %v", id, row.Version, got, version, want)
		}
	}
	a, b := create("Lyrics"), create("Artwork")
	// Submit the two peers in descending UUID order to detect ID sorting.
	if a.ID < b.ID {
		a, b = b, a
	}
	sub := records.Subscription{Object: "Task", ID: a.ID}
	before, err := repo.LiveState(ctx, admin, sub, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	// Parallel tasks can finish independently of all their peers.
	c := fCreate(t, repo, admin, "Task", values{"name": "Mix", "status": "completed", field: []any{values{"id": a.ID}, values{"id": b.ID}}})
	check(a.ID, 2, c.ID)
	check(b.ID, 2, c.ID)
	check(c.ID, 1, a.ID, b.ID)
	sub.After = &before.Cursor
	after, err := repo.LiveState(ctx, admin, sub, "", nil)
	if err != nil || len(after.Changes) != 1 || after.Changes[0].ID != a.ID || after.Changes[0].Version != 2 {
		t.Fatal("missing peer notification", after.Changes, err)
	}
	anchor := records.Ref{Object: "Task", ID: a.ID}
	peers := records.Query{Source: &records.QuerySource{Object: "Task", ID: a.ID}, CandidateField: field}
	page, err := repo.Query(ctx, admin, "Task", peers)
	if err != nil || len(page.Items) != 2 || slices.ContainsFunc(page.Items, func(row records.Row) bool { return row.ID == a.ID }) {
		t.Fatal("candidates", page, err)
	}
	if _, err = repo.ChangeLink(ctx, admin, "Task", a.ID, field, anchor, true, 2); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("self link", err)
	}
	_, err = repo.Update(ctx, admin, "Task", a.ID, records.Change{
		Version: 2, Values: values{field: []any{values{"id": b.ID}, values{"id": c.ID}}},
		Related: []records.Node{{Object: "Task", ID: b.ID, Version: 2, Values: values{field: []any{values{"id": c.ID}}}}},
	})
	if !errors.Is(err, records.ErrInvalid) {
		t.Fatal("contradictory assignments", err)
	}
	edits := []records.MembershipEdit{
		{Anchor: anchor, Field: field, Target: records.Ref{Object: "Task", ID: c.ID}},
		{Anchor: anchor, Field: field, Target: records.Ref{Object: "Task", ID: b.ID}, Add: true},
	}
	if _, err = repo.CheckMembership(ctx, admin, anchor, 2, edits); err != nil {
		t.Fatal(err)
	}
	check(a.ID, 2, c.ID)
	check(c.ID, 1, a.ID, b.ID)
	if _, err = repo.ApplyMembership(ctx, admin, anchor, 2, edits); err != nil {
		t.Fatal(err)
	}
	check(a.ID, 3, b.ID)
	check(b.ID, 3, c.ID, a.ID) // The new reverse link follows the existing peer.
	check(c.ID, 2, b.ID)
	if _, err = repo.Update(ctx, admin, "Task", b.ID, records.Change{Version: 3, Values: values{field: []any{values{"id": a.ID}}}}); err != nil {
		t.Fatal(err)
	}
	check(a.ID, 3, b.ID)
	check(b.ID, 4, a.ID)
	check(c.ID, 3)
	if err = repo.Delete(ctx, admin, "Task", b.ID, 4); err != nil {
		t.Fatal(err)
	}
	check(a.ID, 4)
	if _, err = repo.Restore(ctx, admin, "Task", b.ID, 5); err != nil {
		t.Fatal(err)
	}
	check(a.ID, 5, b.ID)
	check(b.ID, 6, a.ID)
	if _, err = repo.ChangeLink(ctx, admin, "Task", b.ID, field, anchor, false, 6); err != nil {
		t.Fatal(err)
	}
	check(a.ID, 6)
	check(b.ID, 7)
}

func TestTaskRelatedMembershipChecksBothEnds(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, nil)
	actor := discussionMember(t, repo, admin, "designer@example.com")
	type values = map[string]any
	create := func(object string, data values) records.Row {
		t.Helper()
		return fCreate(t, repo.RecordRepository, admin, object, data)
	}
	role := create("Role", values{"key": "design", "name": "Design", "users": []any{values{"id": actor.SubjectID}}})
	if err := repo.publishACL(ctx, admin, "Task", records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"},
		{RoleID: role.ID, Action: "update", Scope: "own"},
		{RoleID: role.ID, Action: "relate", Scope: "all"},
	}}); err != nil {
		t.Fatal(err)
	}
	art := create("Task", values{"name": "Artwork", "assigneeId": actor.SubjectID})
	text := create("Task", values{"name": "Text", "assigneeId": actor.SubjectID})
	mix := create("Task", values{"name": "Mix"})
	private := create("TaskList", values{"name": "Private", "private": true})
	hidden := create("Task", values{"name": "Secret", "listId": private.ID})
	const field = "relatedTasks"
	page, err := repo.Query(ctx, actor, "Task", records.Query{Source: &records.QuerySource{Object: "Task", ID: art.ID}, CandidateField: field})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != text.ID {
		t.Fatal("writable peers", page, err)
	}
	for _, peer := range []records.Row{mix, hidden} {
		_, err = repo.Update(ctx, actor, "Task", art.ID, records.Change{Version: art.Version, Values: values{
			field: []any{values{"id": text.ID}, values{"id": peer.ID}},
		}})
		if !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
			t.Fatal("inaccessible peer", err)
		}
	}
	for _, task := range []records.Row{art, text, mix, hidden} {
		row, err := repo.Get(ctx, admin, "Task", task.ID)
		if err != nil || row.Version != task.Version || len(row.Values[field].([]any)) != 0 {
			t.Fatal("partial link leaked", row, err)
		}
	}
	if _, err = repo.ChangeLink(ctx, actor, "Task", art.ID, field, records.Ref{Object: "Task", ID: text.ID}, true, art.Version); err != nil {
		t.Fatal("authorized peers", err)
	}
}

func TestTaskRelatedMembershipRestoredAfterMerge(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, nil)
	const field = "relatedTasks"
	type values = map[string]any
	create := func(data values) records.Row {
		t.Helper()
		return fCreate(t, repo, admin, "Task", data)
	}
	keeper := create(values{"name": "Mix"})
	duplicate := create(values{"name": "Mix duplicate"})
	art := create(values{"name": "Artwork", field: []any{values{"id": duplicate.ID}}})
	if err := repo.Delete(ctx, admin, "Task", art.ID, art.Version); err != nil {
		t.Fatal(err)
	}
	other, err := repo.Get(ctx, admin, "Task", duplicate.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = repo.Merge(ctx, admin, "Task", records.MergeCommand{Source: mergeID(other), Target: mergeID(keeper), Confirm: true})
	if err != nil {
		t.Fatal(err)
	}
	trash, err := repo.GetTrash(ctx, admin, "Task", art.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Restore(ctx, admin, "Task", art.ID, trash.Version); err != nil {
		t.Fatal(err)
	}
	for id, peer := range map[string]string{keeper.ID: art.ID, art.ID: keeper.ID} {
		row, err := repo.Get(ctx, admin, "Task", id)
		if err != nil || len(row.Values[field].([]any)) != 1 || row.Values[field].([]any)[0].(values)["id"] != peer {
			t.Fatal("broken task link after merge", row, err)
		}
	}
}

func TestTaskRelatedMembershipMergeLinkedPair(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, nil)
	const field = "relatedTasks"
	type values = map[string]any
	create := func(name string, peers ...string) string {
		t.Helper()
		links := make([]any, len(peers))
		for i, peer := range peers {
			links[i] = values{"id": peer}
		}
		return fCreate(t, repo, admin, "Task", values{"name": name, field: links}).ID
	}
	read := func(id string) records.Row {
		t.Helper()
		row, err := repo.Get(ctx, admin, "Task", id)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	keeper := create("Mix")
	duplicate := create("Mix copy", keeper)
	art := create("Artwork", keeper, duplicate)
	text := create("Text", duplicate)
	_, err := repo.Merge(ctx, admin, "Task", records.MergeCommand{
		Target: mergeID(read(keeper)), Source: mergeID(read(duplicate)), Confirm: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string][]string{keeper: {art, text}, text: {keeper}, art: {keeper}} {
		var got []string
		for _, member := range read(id).Values[field].([]any) {
			got = append(got, member.(values)["id"].(string))
		}
		if !slices.Equal(got, want) {
			t.Fatalf("merged task %s peers %v, want %v", id, got, want)
		}
	}
}

func TestTaskSuccessorDelta(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, nil)
	type data = map[string]any
	add := func(name string) records.Ref {
		t.Helper()
		return records.Ref{Object: "Task", ID: fCreate(t, r, p, "Task", data{"name": name}).ID}
	}
	a, b, c := add("Recording"), add("Mix"), add("Publish")
	// The delta order must win even when the UUIDs sort the other way.
	if b.ID < c.ID {
		b, c = c, b
	}
	const field = "successors"
	edit := func(source, target records.Ref, add bool) records.MembershipEdit {
		return records.MembershipEdit{Anchor: source, Target: target, Field: field, Add: add}
	}
	check := func(ref records.Ref, version int64, key string, ids ...string) {
		t.Helper()
		row, err := r.Get(ctx, p, ref.Object, ref.ID)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, member := range row.Values[key].([]any) {
			got = append(got, member.(data)["id"].(string))
		}
		if row.Version != version || !slices.Equal(got, ids) {
			t.Fatal(ref, key, version, ids, row.Version, got)
		}
	}
	for _, key := range []string{"successors", "predecessors", "relatedTasks"} {
		page, err := r.Query(ctx, p, "Task", records.Query{Source: &records.QuerySource{Object: a.Object, ID: a.ID}, CandidateField: key, IncludeTotal: true})
		if err != nil || len(page.Items) != 2 || slices.ContainsFunc(page.Items, func(item records.Row) bool { return item.ID == a.ID }) {
			t.Fatal("self in candidates", key, page, err)
		}
	}
	if _, err := r.ChangeLink(ctx, p, "Task", a.ID, field, b, true, 1); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("non-delta write permitted", err)
	}
	values := data{field: []any{data{"id": b.ID}}}
	if _, err := r.Update(ctx, p, "Task", a.ID, records.Change{Version: 1, Values: values}); err == nil {
		t.Fatal("whole collection replacement permitted")
	}
	values["name"] = "Draft"
	if _, err := r.Create(ctx, p, "Task", records.Change{Values: values}); err == nil {
		t.Fatal("draft assigned inverse relation")
	}
	edits := []records.MembershipEdit{edit(a, b, true), edit(a, c, true)}
	if _, err := r.CheckMembership(ctx, p, a, 1, edits); err != nil {
		t.Fatal("validation", err)
	}
	check(a, 1, field)
	check(b, 1, "predecessors")
	row, err := r.ApplyMembership(ctx, p, a, 1, edits)
	if err != nil || row.Version != 2 {
		t.Fatal("delta", row, err)
	}
	check(a, 2, field, b.ID, c.ID)
	check(b, 2, "predecessors", a.ID)
	check(c, 2, "predecessors", a.ID)
	if _, err := r.ApplyMembership(ctx, p, a, 1, []records.MembershipEdit{edit(a, b, false)}); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("stale version", err)
	}
	if _, err := r.ApplyMembership(ctx, p, b, 2, []records.MembershipEdit{edit(b, c, true), edit(b, a, true)}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("cycle", err)
	}
	check(b, 2, field)
	check(c, 2, "predecessors", a.ID)
	if _, err := r.ApplyMembership(ctx, p, a, 2, []records.MembershipEdit{edit(a, b, false)}); err != nil {
		t.Fatal(err)
	}
	check(a, 3, field, c.ID)
	check(b, 3, "predecessors")
	check(c, 2, "predecessors", a.ID)
}

func TestTaskSuccessorDeltaPermissions(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, nil)
	user := discussionMember(t, r, admin, "reviewer@example.com")
	type data = map[string]any
	create := func(object string, values data) string {
		t.Helper()
		return fCreate(t, r.RecordRepository, admin, object, values).ID
	}
	role := create("Role", data{"name": "Reviewer", "key": "reviewer", "users": []any{data{"id": user.SubjectID}}})
	base := records.ObjectACL{OwnerField: "assignee", Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: "all"}}}
	if err := r.publishACL(ctx, admin, "Task", base); err != nil {
		t.Fatal(err)
	}
	private := create("TaskList", data{"name": "Private", "private": true})
	anchor := records.Ref{Object: "Task", ID: create("Task", data{"name": "Lyrics", "assigneeId": user.SubjectID})}
	peer := create("Task", data{"name": "Track", "assigneeId": user.SubjectID})
	other := create("Task", data{"name": "Other"})
	hidden := create("Task", data{"name": "Private", "listId": private})
	const field = "successors"
	link := func(id string, add bool) records.MembershipEdit {
		return records.MembershipEdit{Anchor: anchor, Target: records.Ref{Object: "Task", ID: id}, Field: field, Add: add}
	}
	for _, required := range []string{"update", "relate"} {
		policy := base
		for _, action := range []string{"update", "relate"} {
			grant := records.RoleGrant{RoleID: role, Action: action, Scope: "all"}
			if action == required {
				grant.FieldAccess = map[string]metadata.AccessLevel{"predecessors": metadata.AccessOwn}
			}
			policy.Grants = append(policy.Grants, grant)
		}
		if err := r.publishACL(ctx, admin, "Task", policy); err != nil {
			t.Fatal(err)
		}
		page, err := r.Query(ctx, user, "Task", records.Query{Source: &records.QuerySource{Object: "Task", ID: anchor.ID}, CandidateField: field})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != peer {
			t.Fatal(required, "candidates", page, err)
		}
		for _, id := range []string{other, hidden} {
			edits := []records.MembershipEdit{link(peer, true), link(id, true)}
			_, preview := r.CheckMembership(ctx, user, anchor, 1, edits)
			_, save := r.ApplyMembership(ctx, user, anchor, 1, edits)
			for _, err := range []error{preview, save} {
				if !errors.Is(err, records.ErrNotFound) && !errors.Is(err, records.ErrForbidden) {
					t.Fatal(required, "restricted owner", id, err)
				}
			}
		}
		row, err := r.Get(ctx, admin, "Task", peer)
		if err != nil || row.Version != 1 || len(row.Values["predecessors"].([]any)) != 0 {
			t.Fatal(required, "partial write", row, err)
		}
	}
	if _, err := r.ApplyMembership(ctx, user, anchor, 1, []records.MembershipEdit{link(peer, true)}); err != nil {
		t.Fatal("allowed owner", err)
	}
}
