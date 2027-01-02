package postgres

import (
	"encoding/json"
	"testing"

	"mpcrm/internal/core/records"
)

func TestPairedContacts(t *testing.T) {
	f := schemaPlanFixture(t)
	ctx := t.Context()
	person := json.RawMessage(`{"settings":{"objectType":"contact"}}`)
	_, err := f.catalog.SubmitAs(ctx, f.actor, f.catalog.Snapshot().Digest(), map[string]json.RawMessage{
		"Person": person, "Company": person,
		"Memo": json.RawMessage(`{"settings":{"groupEnabled":true,"assigneeEnabled":true,"teamEnabled":true,"contactEnabled":true,"contactTargets":["Person","Company"]}}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	a := fCreate(t, f.repo, f.actor, "Person", map[string]any{"name": "A"})
	b := fCreate(t, f.repo, f.actor, "Company", map[string]any{"name": "B"})
	c := fCreate(t, f.repo, f.actor, "Person", map[string]any{"name": "C"})
	member := discussionMember(t, &aclFixture{service: f.db}, f.actor, "participant")
	group := fCreate(t, f.repo, f.actor, "Group", map[string]any{"name": "Sales"})
	row := fCreate(t, f.repo, f.actor, "Memo", map[string]any{
		"name": "M", "contactId": a.ID, "contactParentType": "Person",
		"assigneeId": f.actor.SubjectID,
		"group":      []any{map[string]any{"id": group.ID}},
		"team":       []any{map[string]any{"id": f.actor.SubjectID}, map[string]any{"id": member.SubjectID}},
	})
	check := func(ids ...string) {
		t.Helper()
		row, err = f.repo.Get(ctx, f.actor, "Memo", row.ID)
		if err != nil {
			t.Fatal(err)
		}
		members, _ := row.Values["contacts"].([]any)
		groups, _ := row.Values["group"].([]any)
		if len(groups) != 1 || groups[0].(map[string]any)["id"] != group.ID {
			t.Fatal(groups)
		}
		if len(members) != len(ids) || row.Values["assigneeId"] != f.actor.SubjectID {
			t.Fatal(row.Values)
		}
		for i, id := range ids {
			if members[i].(map[string]any)["id"] != id {
				t.Fatal(members)
			}
		}
	}
	update := func(values map[string]any) {
		t.Helper()
		_, err = f.repo.Update(ctx, f.actor, "Memo", row.ID, records.Change{Version: row.Version, Values: values})
		if err != nil {
			t.Fatal(err)
		}
	}
	const both = `{"settings":{"contactsEnabled":true}}`
	f.saveArchive(t, both)
	check(a.ID)
	if len(row.Values["team"].([]any)) != 2 {
		t.Fatal(row.Values)
	}
	if _, err = f.repo.Get(ctx, member, "Memo", row.ID); err == nil {
		t.Fatal("team membership granted read access")
	}
	filter := func(field, id string, want int) {
		t.Helper()
		page, err := f.repo.Query(ctx, f.actor, "Memo", records.Query{Filter: json.RawMessage(`{"field":"` + field + `","op":"has","value":"` + id + `"}`)})
		if err != nil || len(page.Items) != want {
			t.Fatal(field, err, len(page.Items))
		}
	}
	filter("team", member.SubjectID, 1)
	filter("contacts:Person", a.ID, 1)
	filter("contact:Person", a.ID, 1)
	update(map[string]any{"team": []any{}, "contacts": []any{map[string]any{"id": b.ID, "parentType": "Company"}, map[string]any{"id": a.ID, "parentType": "Person"}}})
	check(a.ID, b.ID)
	filter("team", member.SubjectID, 0)
	for range 2 {
		update(map[string]any{"contactId": b.ID, "contactParentType": "Company"})
		check(b.ID, a.ID)
	}
	update(map[string]any{"contactId": c.ID, "contactParentType": "Person"})
	check(c.ID, b.ID, a.ID)
	if _, err = f.repo.ChangeLink(ctx, f.actor, "Memo", row.ID, "contacts", records.Ref{Object: "Person", ID: c.ID}, false, row.Version); err == nil {
		t.Fatal("removed primary")
	}
	update(map[string]any{"contactId": nil, "contactParentType": nil})
	check(c.ID, b.ID, a.ID)
	f.saveArchive(t, `{"settings":{"contactsEnabled":false}}`)
	f.saveArchive(t, both)
	check(c.ID, b.ID, a.ID)
}
