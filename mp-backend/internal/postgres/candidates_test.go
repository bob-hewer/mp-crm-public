package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

func TestCandidateQueryHonorsFilterSourceAndCursor(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Offer.json": {Data: []byte(`{"fields":{"price":{"type":"integer"},"privateNote":{"type":"short_text"}}}`)},
		"definition/objects/Deal.json":  {Data: []byte(`{"fields":{"budget":{"type":"integer"},"cap":{"type":"expression","settings":{"expressionTemplate":{"source":"{budget} * 2"}}},"offer":{"type":"relation","settings":{"filters":{"Offer":[{"field":"price","op":"lte","value":{"expr":"$source.cap"}}]}}},"other":{"type":"relation"}},"relations":{"offer":{"targets":["Offer"]},"other":{"targets":["Offer"]}}}`)},
	})
	makeRow := func(obj string, values map[string]any) records.Row {
		t.Helper()
		r, err := repo.Create(ctx, p, obj, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	source := makeRow("Deal", map[string]any{"name": "D", "budget": 5})
	for i, name := range []string{"Alpha", "Beta", "Gamma"} {
		makeRow("Offer", map[string]any{"name": name, "price": i * 10, "privateNote": "omit"})
	}
	q := records.Query{CandidateField: "offer", Source: &records.QuerySource{Object: "Deal", ID: source.ID}, Limit: 1, IncludeTotal: true, Sort: []records.QuerySort{{Field: "price"}}}
	page, err := repo.Query(ctx, p, "Offer", q)
	if err != nil || page.Total == nil || *page.Total != 2 || page.NextCursor == "" || len(page.Items) != 1 || len(page.Items[0].Values) != 1 || page.Items[0].Values["name"] != "Alpha" {
		t.Fatal(page, err)
	}
	q.Cursor = page.NextCursor
	q.CandidateField = "other"
	if _, err := repo.Query(ctx, p, "Offer", q); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	q.Cursor = ""
	q.CandidateField = "offer"
	q.FilterText = "price > 0"
	q.Fields = []string{"price"}
	page, err = repo.Query(ctx, p, "Offer", q)
	if err != nil || page.Total == nil || *page.Total != 1 || len(page.Items) != 1 || page.Items[0].Values["price"] != int64(10) {
		t.Fatal(page, err)
	}
	if _, err = repo.Query(ctx, p, "Deal", q); !errors.Is(err, records.ErrInvalid) {
		t.Fatal(err)
	}
	q.FilterText = ""
	q.Filter = json.RawMessage(`{"op":"gt","field":"price","value":10}`)
	q.CountOnly = true
	draft := &records.DraftView{ID: records.NewID(), Revision: 3, Values: map[string]any{"name": "Draft", "budget": 10}}
	q.Source = &records.QuerySource{Object: "Deal", ID: draft.ID, DraftRevision: 3, Draft: draft}
	page, err = repo.Query(ctx, p, "Offer", q)
	if err != nil || page.Total == nil || *page.Total != 1 {
		t.Fatal(page, err)
	}
	q.Source.DraftRevision = 4
	if _, err := repo.Query(ctx, p, "Offer", q); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal(err)
	}
}

func TestCandidateInverseFiltersAndOneToOne(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Permit.json": {Data: []byte(`{"settings":{"indexes":{"fields":[{"field":"car","unique":true}]}},"fields":{"rating":{"type":"integer"},"car":{"type":"relation","settings":{"filters":{"Car":[
			{"field":"cost","op":"lte","value":{"source":"rating"}},{"field":"name","op":"oneOf","value":{"source":"models"}},
			{"field":"flags","op":"isNull"},{"field":"replacement","op":"isNull"}
		]}}},"models":{"type":"string_array"}},"relations":{"car":{"targets":["Car"]}}}`)},
		"definition/objects/Car.json": {Data: []byte(`{"fields":{"cost":{"type":"integer"},"flags":{"type":"string_array"},"replacement":{"type":"relation"},"permit":{"type":"relation"}},"relations":{"permit":{"targets":["Permit"],"inverseOf":"car"},"replacement":{"targets":["Car"]}}}`)},
	})
	create := func(object string, v map[string]any) records.Row {
		t.Helper()
		row, err := repo.Create(ctx, p, object, records.Change{Values: v})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	car := create("Car", map[string]any{"name": "A", "cost": 9})
	other := create("Car", map[string]any{"name": "B", "cost": 1})
	permit := func(name string, rating int, models ...string) records.Row {
		items := []any{}
		for _, s := range models {
			items = append(items, s)
		}
		return create("Permit", map[string]any{"name": name, "rating": rating, "models": items})
	}
	good := permit("Suitable", 10, "A", "B")
	small := permit("Low rating", 5, "A", "B")
	_ = permit("Different model", 10, "B")
	check := func(id string, expected ...string) {
		t.Helper()
		q := records.Query{CandidateField: "permit", Source: &records.QuerySource{Object: "Car", ID: id}, IncludeTotal: true}
		page, err := repo.Query(ctx, p, "Permit", q)
		if err != nil || page.Total == nil || *page.Total != int64(len(expected)) || len(page.Items) != len(expected) {
			t.Fatal(page, err)
		}
		for i, row := range page.Items {
			if row.ID != expected[i] {
				t.Fatal(row.ID, expected)
			}
		}
	}
	check(car.ID, good.ID)
	check(create("Car", map[string]any{"name": "A", "cost": 9, "flags": []any{"blocked"}}).ID)
	check(create("Car", map[string]any{"name": "A", "cost": 9, "replacementId": other.ID}).ID)
	if _, err := repo.Update(ctx, p, "Permit", good.ID, records.Change{Version: good.Version, Values: map[string]any{"carId": other.ID}}); err != nil {
		t.Fatal(err)
	}
	check(car.ID)
	q := records.Query{CandidateField: "car", Source: &records.QuerySource{Object: "Permit", ID: small.ID}}
	if page, err := repo.Query(ctx, p, "Car", q); err != nil || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
}

func TestContactTupleQueryAndSharedChoices(t *testing.T) {
	ctx := t.Context()
	catalog := func(choices string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(`{"name":"Channels","options":` + choices + `}`)}
	}
	files := fstest.MapFS{
		"definition/catalogs/7fe7314b-e496-45d2-8b2f-b60e445db0d1.json": catalog("[]"),
		"definition/objects/Deal.json":                                  {Data: []byte(`{"fields":{"channel":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"7fe7314b-e496-45d2-8b2f-b60e445db0d1"}}},"office":{"type":"contact"},"contacts":{"type":"multi_contact"}}}`)},
	}
	repo, _, p := aclRecordFixture(t, files)
	files["definition/catalogs/7fe7314b-e496-45d2-8b2f-b60e445db0d1.json"] = catalog(`["direct",{"key":"legacy","label":"Legacy","active":false}]`)
	next, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	if err = repo.service.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	repo.catalog = next
	repo.service.PrepareRecordModel(next)
	schema, err := repo.RecordSchema(ctx, p, "Deal")
	if err != nil {
		t.Fatal(err)
	}
	choices := schema.Fields["channel"].Settings
	var source struct{ Kind, CatalogID string }
	var options []json.RawMessage
	if json.Unmarshal(choices["optionSource"], &source) != nil || source.Kind != "catalog" ||
		source.CatalogID != "7fe7314b-e496-45d2-8b2f-b60e445db0d1" ||
		json.Unmarshal(choices["options"], &options) != nil || len(options) != 2 {
		t.Fatal(choices)
	}
	attrs := schema.Fields["contacts"].Attributes
	var value records.AttributeDescription
	for _, a := range attrs {
		if a.Role == "value" {
			value = a
		}
	}
	if len(attrs) != 3 || value.Key != "contactsValue" || !slices.Equal(value.Operators, []string{"contains", "notContains", "isNull"}) || value.Sortable {
		t.Fatal(attrs)
	}
	row, err := repo.Create(ctx, p, "Deal", records.Change{Values: map[string]any{
		"name": "New", "channel": "direct", "officeKind": "phone", "officeValue": "  +12025550129 ", "officeLabel": "Office",
		"contacts": []any{map[string]any{"kind": "email", "value": "sales@EXAMPLE.TEST", "label": "Sales"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	page, err := repo.Query(ctx, p, "Deal", records.Query{Fields: []string{"office", "contacts", "channel"}, FilterText: `contactsValue contains "sales@example.test" and officeKind = "phone"`})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != row.ID || page.Items[0].Values["officeValue"] != "+12025550129" || page.Items[0].Values["channel"] != "direct" {
		t.Fatal(page, err)
	}
}

func TestInversePickerUsesTargetMutationScopes(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Team.json":   {Data: []byte(`{"fields":{"tickets":{"type":"relation_many"}},"relations":{"tickets":{"targets":["Ticket"],"inverseOf":"team"}}}`)},
		"definition/objects/Ticket.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"},"team":{"type":"relation"}},"relations":{"owner":{"targets":["User"]},"team":{"targets":["Team"]}}}`)},
	})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "Picker", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	create := func(object string, v map[string]any) records.Row {
		t.Helper()
		r, err := repo.Create(ctx, p, object, records.Change{Values: v})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	role := create("Role", map[string]any{"key": "seller", "name": "Seller", "users": []any{map[string]any{"id": actor.SubjectID}}})
	team := create("Team", map[string]any{"name": "Sales"})
	otherTeam := create("Team", map[string]any{"name": "Support"})
	busy := create("Ticket", map[string]any{"name": "Busy", "ownerId": actor.SubjectID, "teamId": otherTeam.ID})
	kept := create("Ticket", map[string]any{"name": "Kept", "ownerId": actor.SubjectID, "teamId": team.ID})
	mine := create("Ticket", map[string]any{"name": "Mine", "ownerId": actor.SubjectID})
	create("Ticket", map[string]any{"name": "Other", "ownerId": p.SubjectID})
	grant := func(action, scope string) records.RoleGrant {
		return records.RoleGrant{RoleID: role.ID, Action: action, Scope: scope}
	}
	if err := repo.publishACL(ctx, p, "Team", records.ObjectACL{Grants: []records.RoleGrant{grant("read", "all"), grant("update", "all"), grant("relate", "all")}}); err != nil {
		t.Fatal(err)
	}
	policy := records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{grant("read", "all"), grant("relate", "all")}}
	if err := repo.publishACL(ctx, p, "Ticket", policy); err != nil {
		t.Fatal(err)
	}
	q := records.Query{CandidateField: "tickets", Source: &records.QuerySource{Object: "Team", ID: team.ID}, IncludeTotal: true}
	if _, err := repo.Query(ctx, actor, "Ticket", q); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("not authorized to change ticket", err)
	}
	policy.Grants = append(policy.Grants, grant("update", "own"))
	if err := repo.publishACL(ctx, p, "Ticket", policy); err != nil {
		t.Fatal(err)
	}
	q.Sort = []records.QuerySort{{Field: "name"}}
	q.Limit = 1
	for _, want := range []string{kept.ID, mine.ID} {
		page, err := repo.Query(ctx, actor, "Ticket", q)
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != want || page.Total == nil || *page.Total != 2 {
			t.Fatal(page, err)
		}
		q.Cursor = page.NextCursor
	}
	if q.Cursor != "" {
		t.Fatal("unexpected third page")
	}
	q.CountOnly = true
	q.Search = "Busy"
	if page, err := repo.Query(ctx, actor, "Ticket", q); err != nil || page.Total == nil || *page.Total != 0 {
		t.Fatal(page, err)
	}
	// Both parents already own tickets. A non-unique FK can still point at
	// either parent when changing it explicitly from the owning field.
	direct := records.Query{CandidateField: "team", Source: &records.QuerySource{Object: "Ticket", ID: busy.ID}, CountOnly: true}
	if page, err := repo.Query(ctx, p, "Team", direct); err != nil || page.Total == nil || *page.Total != 2 {
		t.Fatal(page, err)
	}
	if _, err := repo.Update(ctx, p, "Ticket", busy.ID, records.Change{Version: busy.Version, Values: map[string]any{"teamId": team.ID}}); err != nil {
		t.Fatal(err)
	}
	if page, err := repo.Query(ctx, actor, "Ticket", q); err != nil || page.Total == nil || *page.Total != 1 {
		t.Fatal(page, err)
	}
}
