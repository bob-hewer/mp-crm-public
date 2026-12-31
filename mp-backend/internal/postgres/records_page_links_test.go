package postgres

import (
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Twenty endpoints share the same target type. The memberships are still
// specific to each field and its permitted source rows.
func TestPageRelationBatchCost(t *testing.T) {
	ctx := t.Context()
	fields := map[string]any{"owner": map[string]string{"type": "relation"}}
	relations := map[string]any{"owner": map[string][]string{"targets": {"User"}}}
	names := []string{"name"}
	for i := range 10 {
		one, many := fmt.Sprintf("party%d", i), fmt.Sprintf("people%d", i)
		fields[one] = map[string]string{"type": "relation"}
		fields[many] = map[string]string{"type": "relation_many"}
		for _, name := range []string{one, many} {
			names = append(names, name)
			relations[name] = map[string][]string{"targets": {"Person"}}
		}
	}
	raw, err := json.Marshal(map[string]any{"fields": fields, "relations": relations})
	if err != nil {
		t.Fatal(err)
	}
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Batch.json":  {Data: raw},
		"definition/objects/Person.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)},
	})
	actor, role := costActor(t, repo, admin)
	if err = repo.publishACL(ctx, admin, "Person", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: "own"}}}); err != nil {
		t.Fatal(err)
	}
	policy := records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{{
		RoleID: role, Action: "read", Scope: "all", Fields: names,
		FieldAccess:     map[string]metadata.AccessLevel{"people0": metadata.AccessOwn},
		AttributeAccess: map[string]metadata.AccessLevel{"party1Id": metadata.AccessNone, "party2Name": metadata.AccessNone},
	}}}
	if err = repo.publishACL(ctx, admin, "Batch", policy); err != nil {
		t.Fatal(err)
	}
	open := fCreate(t, repo, admin, "Person", map[string]any{"name": "Open", "ownerId": actor.SubjectID})
	closed := fCreate(t, repo, admin, "Person", map[string]any{"name": "Closed", "ownerId": admin.SubjectID})
	values := map[string]any{"name": "A", "ownerId": actor.SubjectID}
	for i := range 10 {
		values[fmt.Sprintf("party%dId", i)] = open.ID
		values[fmt.Sprintf("people%d", i)] = []any{map[string]any{"id": open.ID}, map[string]any{"id": closed.ID}}
	}
	values["party0Id"] = closed.ID
	values["people3"] = []any{}
	a := fCreate(t, repo, admin, "Batch", values)
	values["ownerId"] = admin.SubjectID
	values["name"] = "B"
	values["party0Id"] = open.ID
	// Opposite orders on the two rows rule out UUID sorting for any pair of IDs.
	values["people9"] = []any{map[string]any{"id": closed.ID}, map[string]any{"id": open.ID}}
	b := fCreate(t, repo, admin, "Batch", values)
	reader, tr := costReader(t, repo.RecordRepository, pool)
	page := func(selected []string) (map[string]records.Row, int64) {
		t.Helper()
		tr.n.Store(0)
		result, err := reader.Query(ctx, actor, "Batch", records.Query{Fields: selected, Limit: 200})
		if err != nil || len(result.Items) != 2 {
			t.Fatal(err, len(result.Items))
		}
		rows := map[string]records.Row{}
		for _, r := range result.Items {
			rows[r.ID] = r
		}
		return rows, tr.n.Load()
	}
	narrow, oneCost := page([]string{"people0"})
	wide, manyCost := page(names)
	t.Logf("SQL for 1 and 20 relation fields: %d and %d", oneCost, manyCost)
	if manyCost > oneCost+1 {
		t.Errorf("repeated membership or title loads: %d vs %d", manyCost, oneCost)
	}
	if _, ok := wide[b.ID].Values["people0"]; ok {
		t.Fatal("own-only relation on another row")
	}
	if !reflect.DeepEqual(narrow[a.ID].Values["people0"], wide[a.ID].Values["people0"]) {
		t.Fatal("page changed the relation projection")
	}
	for _, row := range wide {
		if _, ok := row.Values["party1Id"]; ok || row.RelationAccess["party1"].CanOpen || row.Values["party1Name"] != "Open" {
			t.Fatal("withheld identity")
		}
		if _, ok := row.Values["party2Name"]; ok || !row.RelationAccess["party2"].CanOpen || row.Values["party2Id"] != open.ID {
			t.Fatal("withheld label")
		}
		if got := row.Values["people3"]; !reflect.DeepEqual(got, []any{}) {
			t.Fatal("empty membership", got)
		}
		items, ok := row.Values["people9"].([]any)
		if !ok || len(items) != 2 {
			t.Fatal("missing members", items)
		}
		first, second := items[0], items[1]
		if row.ID == b.ID {
			first, second = second, first
		}
		if !reflect.DeepEqual(first, map[string]any{"name": "Open", "canOpen": true, "id": open.ID}) || !reflect.DeepEqual(second, map[string]any{"name": "Closed", "canOpen": false}) {
			t.Fatal("mixed access or ordering", items)
		}
	}
	if _, ok := wide[a.ID].Values["party0Id"]; ok || wide[a.ID].Values["party0Name"] != "Closed" || wide[a.ID].RelationAccess["party0"].CanOpen || wide[b.ID].Values["party0Id"] != open.ID || !wide[b.ID].RelationAccess["party0"].CanOpen {
		t.Fatal("links combined across rows")
	}
	tr.n.Store(0)
	card, err := reader.Get(ctx, actor, "Batch", a.ID)
	if err != nil || !reflect.DeepEqual(wide[a.ID].Values, card.Values) || !reflect.DeepEqual(wide[a.ID].RelationAccess, card.RelationAccess) || tr.n.Load() > oneCost+1 {
		t.Fatal("card projection or cost", err, tr.n.Load())
	}
}
