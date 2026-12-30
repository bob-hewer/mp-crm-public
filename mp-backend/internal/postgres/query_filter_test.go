package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func filterFixture(t *testing.T) *recordTx {
	t.Helper()
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"age":{"type":"integer"},"private":{"type":"short_text","settings":{"query":{"filter":false}}}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	return &recordTx{recordModel: newRecordModel(c), decisions: map[string]metadata.RecordAccess{"Note": {Admin: true}}}
}

func TestQueryFilterSharesTypedPredicate(t *testing.T) {
	tx := filterFixture(t)
	var a, b selection
	raw := json.RawMessage(`{"op":"and","args":[{"field":"name","op":"contains","value":"O'Reilly_%"},{"field":"age","op":"gte","value":-42}]}`)
	stmt, err := tx.queryFilter("Note", raw, "", &a)
	if err != nil {
		t.Fatal(err)
	}
	other, err := tx.queryFilter("Note", nil, `name contains "O'Reilly_%" and age >= -42`, &b)
	if err != nil || stmt != other || !reflect.DeepEqual(a, b) || strings.Contains(stmt, "Reilly") || len(a.args) != 2 {
		t.Fatal(stmt, a, other, b, err)
	}
	for _, bad := range []string{`age = true`, `age = 9007199254740992`, `age = 0 or true`, `age = 1; select 2`, `age = 1 // comment`, `age = 01`, `age = 1 AND`, `age = 1)`, `private = "x"`, `name = 1`, `missing isNull`, strings.Repeat("not ", 20) + "age = 0"} {
		if _, err := tx.queryFilter("Note", nil, bad, &a); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %q: %v", bad, err)
		}
	}
	for _, raw := range []string{`{}`, `null`, `{"op":"or","args":[]}`, `{"op":"not","args":[]}`, `{"op":"isNull","field":"age","value":null}`, `{"op":"isNull","field":"age","field":"age"}`} {
		if _, err := tx.queryFilter("Note", json.RawMessage(raw), "", &a); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %q: %v", raw, err)
		}
	}
}

func TestQueryFilterNotDoesNotInvertACL(t *testing.T) {
	tx := filterFixture(t)
	tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
		{Action: "read", Scope: "all", Fields: []string{"name"}},
		{Action: "read", Scope: "own", Fields: []string{"age"}},
	}}}
	var a selection
	stmt, err := tx.queryFilter("Note", nil, `not (age isNull or age > 5)`, &a)
	if err != nil || !strings.Contains(stmt, "CASE WHEN") || !strings.Contains(stmt, "NOT") || !strings.Contains(stmt, attr("createdById")) {
		t.Fatal(stmt, err)
	}
}

func TestQueryFilterStoredValuesAndVisibleMembership(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
 "fields":{"name":{"type":"short_text"},"age":{"type":"integer"},"active":{"type":"boolean"},
 "day":{"type":"date"},"price":{"type":"decimal"},"previous":{"type":"relation"},
 "children":{"type":"relation_many"},"markers":{"type":"relation_many"}},
 "relations":{"previous":{"targets":["Note"]},"children":{"targets":["Note"],"inverseOf":"previous"},"markers":{"targets":["Note"]}}
 }`)}})
	ctx := t.Context()
	a, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{"name": "first"}})
	if err != nil {
		t.Fatal(err)
	}
	b, err := repo.Create(ctx, p, "Note", records.Change{Values: map[string]any{
		"name": "Root_%ЁЖИК", "age": 42, "day": "2025-01-30", "price": "101.01", "active": true, "previousId": a.ID,
		"markers": []any{map[string]any{"id": a.ID}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ expr, want string }{
		{`age >= 42 and active = true and day < "2026-01-01" and price > "99.99"`, b.ID},
		{`name startsWith "root" and name contains "_%ёжик"`, b.ID},
		{`name endsWith "%ёжик" and not name endsWith "Root"`, b.ID},
		{`not age = 42`, a.ID},
		{`not (age = 41 or name = "Root_%ЁЖИК")`, a.ID},
		{`age = 42 and not name = "root_%ёжик"`, b.ID},
		{`age isNull or age > 42 and name = "first"`, a.ID},
		{`day < $context.today and createdAt <= $context.now and createdBy has $context.actor`, b.ID},
		{`previous has "` + a.ID + `"`, b.ID},
		{`children has "` + b.ID + `"`, a.ID},
		{`markers has "` + a.ID + `"`, b.ID},
		{`previous isNull`, a.ID},
		{`not previous isNull`, b.ID},
		{`children isNull`, b.ID},
		{`not markers isNull`, b.ID},
	} {
		page, err := repo.Query(ctx, p, "Note", records.Query{FilterText: tc.expr, IncludeTotal: true, Fields: []string{"name"}})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.want || page.Total == nil || *page.Total != 1 {
			t.Errorf("%s: got %+v, %v, want %s", tc.expr, page, err, tc.want)
		}
	}
	err = repo.run(ctx, p, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		tx.evaluationTime = time.Date(2025, 1, 31, 22, 30, 0, 0, time.UTC)
		// In Moscow February has started. The same calendar field still
		// belongs to January for both readers, regardless of client locale.
		for _, raw := range []string{
			`{"field":"day","op":"eq","value":{"context":"currentMonth"}}`,
			`{"field":"day","op":"eq","value":{"context":"previousMonth","timeZone":"Europe/Moscow"}}`,
			`{"field":"day","op":"ne","value":{"context":"previousYear"}}`,
		} {
			page, err := tx.queryPage("Note", records.Query{Filter: json.RawMessage(raw), Limit: records.DefaultPageSize})
			if err != nil || len(page.Items) != 1 || page.Items[0].ID != b.ID {
				t.Errorf("%s: %+v %v", raw, page, err)
			}
		}
		// Exercise both NULL and a stored number with a field grant restricted to
		// owned rows. No predicate polarity may distinguish those hidden values.
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name"}},
			{Action: "read", Scope: "own", Fields: []string{"age"}},
		}}}
		for _, raw := range []string{
			`{"expr":"OR(1=1, IS_NULL(age))","op":"eq","value":true}`,
			`{"expr":"AND(1=2, IS_NULL(age))","op":"eq","value":false}`,
		} {
			page, err := tx.queryPage("Note", records.Query{Filter: json.RawMessage(raw), CountOnly: true})
			if err != nil || page.Total == nil || *page.Total != 2 {
				t.Errorf("%s: skipped inputs cannot suppress a result: %+v, %v", raw, page, err)
			}
		}
		for _, raw := range []string{
			`{"expr":"OR(IS_NULL(age),1=1)","op":"eq","value":true}`,
			`{"op":"not","args":[{"expr":"age * 0","op":"eq","value":1}]}`,
			`{"expr":"0","op":"eq","value":{"expr":"age + 0"}}`,
		} {
			page, err := tx.queryPage("Note", records.Query{Filter: json.RawMessage(raw), IncludeTotal: true})
			if err != nil {
				return err
			}
			if page.Total == nil || *page.Total != 0 || len(page.Items) != 0 {
				t.Errorf("%s exposed hidden values: %+v", raw, page)
			}
		}
		for _, text := range []string{"age isNull", "not age isNull", "age = 42", "not age = 41"} {
			page, err := tx.queryPage("Note", records.Query{FilterText: text, IncludeTotal: true})
			if err != nil {
				return err
			}
			if page.Total == nil || *page.Total != 0 || len(page.Items) != 0 {
				t.Errorf("%s exposed hidden values: %+v", text, page)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestQueryMembershipAlternatives(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{
		"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)}})
	var options []string
	for i := range 9 {
		member := discussionMember(t, repo, admin, fmt.Sprintf("owner_%02d", i))
		options = append(options, `{"field":"owner","op":"has","value":"`+member.SubjectID+`"}`)
		if i == 8 {
			fCreate(t, repo, admin, "Deal", map[string]any{"name": "Included", "ownerId": member.SubjectID})
		}
	}
	fCreate(t, repo, admin, "Deal", map[string]any{"name": "Other", "ownerId": admin.SubjectID})
	filter := json.RawMessage(`{"op":"or","args":[` + strings.Join(options, ",") + `]}`)
	spec := records.ViewSpec{Name: "Owners", Scope: records.PersonalView, Filter: filter}
	if _, err := repo.CreateView(ctx, admin, "Deal", spec); err != nil {
		t.Fatal(err)
	}
	if err := repo.run(ctx, admin, func(tx *recordTx) error {
		if err := tx.allow("Deal", "read"); err != nil {
			return err
		}
		plan := tx.baseSelection("Deal")
		stmt, err := tx.queryFilter("Deal", filter, "", &plan)
		if err != nil || strings.Count(plan.tables, " AS query_scope ") != 1 || strings.Count(stmt, "ANY(") != 1 {
			t.Errorf("expected a single authorized membership check: %s (%v)", stmt, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		raw  json.RawMessage
		want string
	}{
		{filter, "Included"},
		{json.RawMessage(`{"op":"not","args":[` + string(filter) + `]}`), "Other"},
	} {
		page, err := repo.Query(ctx, admin, "Deal", records.Query{Filter: test.raw, Fields: []string{"name"}})
		if err != nil || len(page.Items) != 1 || page.Items[0].Values["name"] != test.want {
			t.Errorf("%s: %+v %v", test.want, page, err)
		}
	}
	// A missing last identity must still prevent sharing the whole view.
	options[8] = `{"field":"owner","op":"has","value":"` + records.NewID() + `"}`
	spec.Name = "Unavailable"
	spec.Filter = json.RawMessage(`{"op":"or","args":[` + strings.Join(options, ",") + `]}`)
	if _, err := repo.CreateView(ctx, admin, "Deal", spec); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted unavailable identity", err)
	}
}

func TestQueryRelatedOperands(t *testing.T) {
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"},"parent":{"type":"relation"}},"relations":{"parent":{"targets":["Note"]}}}`)}})
	ctx := t.Context()
	add := func(rank int64, parent string) string {
		t.Helper()
		v := map[string]any{"name": "Item", "rank": rank}
		if parent != "" {
			v["parentId"] = parent
		}
		row, err := repo.Create(ctx, p, "Note", records.Change{Values: v})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	root := add(3, "")
	middle := add(2, root)
	leaf := add(4, middle)
	for _, text := range []string{"rank > parent.parent.rank", "parent.rank < parent.parent.rank", "parent.parent.rank = 3 and parent.parent.name = name"} {
		page, err := repo.Query(ctx, p, "Note", records.Query{FilterText: text, Fields: []string{}, IncludeTotal: true})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != leaf || page.Total == nil || *page.Total != 1 {
			t.Errorf("%s: %+v %v", text, page, err)
		}
	}
	for _, text := range []string{"rank > parent.parent.parent.rank", "rank > parent.name", "rank > parent.bad"} {
		if _, err := repo.Query(ctx, p, "Note", records.Query{FilterText: text}); !errors.Is(err, records.ErrInvalid) {
			t.Error(text, err)
		}
	}
}

func TestRelatedConditionsShareNullAndAccessSemantics(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"rank":{"type":"integer"},"parent":{"type":"relation"}},"relations":{"parent":{"targets":["Note"]}}}`)}})
	ctx := t.Context()
	add := func(values map[string]any) string {
		t.Helper()
		row, err := repo.Create(ctx, admin, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	parent := add(map[string]any{"name": "Target", "rank": 7})
	child := add(map[string]any{"name": "Child", "parentId": parent})
	// Both executors must agree when a missing path and a present value
	// are operands of the same expression.
	values := map[string]map[string]any{
		parent: {"rank": 7, "parent.rank": nil, "parent.parent.rank": nil},
		child:  {"rank": nil, "parent.rank": 7, "parent.parent.rank": nil},
	}
	for _, text := range []string{"rank != parent.rank", "not rank > parent.rank", "parent.rank = parent.parent.rank", "not parent.rank isNull", "rank < parent.rank or rank isNull"} {
		node, err := expressions.Parse(nil, text)
		if err != nil {
			t.Fatal(err)
		}
		page, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: text})
		if err != nil {
			t.Fatal(err)
		}
		for id, data := range values {
			got, err := expressions.Evaluate(node, func(path string) (expressions.Value, error) {
				return expressions.Value{Kind: "integer", Data: data[path]}, nil
			})
			match := slices.ContainsFunc(page.Items, func(row records.Row) bool { return row.ID == id })
			if err != nil || match != (got == expressions.True) {
				t.Fatalf("%s, row %s: SQL=%v Go=%v err=%v", text, id, match, got, err)
			}
		}
	}
	// A visible link and hidden attribute must never be treated as an empty
	// target attribute. A genuinely absent link is an accessible null.
	err := repo.run(ctx, admin, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name", "parent"}},
			{Action: "read", Scope: "own", Fields: []string{"rank"}},
		}}}
		for _, text := range []string{"parent.rank isNull", "not parent.rank = 8"} {
			page, err := tx.queryPage("Note", records.Query{FilterText: text, Limit: 10, IncludeTotal: true})
			if err != nil {
				return err
			}
			if len(page.Items) != 1 || page.Items[0].ID != parent || *page.Total != 1 {
				t.Errorf("%s exposed hidden target: %+v", text, page)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
