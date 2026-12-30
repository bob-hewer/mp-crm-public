package postgres

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestQueryCollectionBothDirections(t *testing.T) {
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
 "fields":{"labels":{"type":"string_array"},"rank":{"type":"integer"},"price":{"type":"decimal"},"previous":{"type":"relation"},
 "children":{"type":"relation_many"},"markers":{"type":"relation_many"}},
 "relations":{"previous":{"targets":["Note"]},"children":{"targets":["Note"],"inverseOf":"previous"},"markers":{"targets":["Note"]}}
 }`)}})
	ctx := t.Context()
	add := func(values map[string]any) string {
		t.Helper()
		row, err := repo.Create(ctx, admin, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	first := add(map[string]any{"name": "first", "labels": []any{"first", "second", "name'x"}, "rank": 10, "price": "42.00"})
	second := add(map[string]any{"name": "second", "rank": 42, "previousId": first, "markers": []any{map[string]any{"id": first}}})
	for _, tc := range []struct{ text, id string }{
		{`rank oneOf [0,42]`, second},
		{`price oneOf ["42.0"]`, first},
		{`price notOneOf ["42"]`, second},
		{`name oneOf ["first","third"]`, first},
		{`rank notOneOf [10]`, second},
		{`name oneOf labels`, first},
		{`name notOneOf labels`, second},
		{`labels contains name`, first},
		{`labels isNull`, second},
		{`not labels isNull`, first},
		{`labels notContains name`, second},
		{`labels contains "name'x"`, first},
		{`labels notContains "second"`, second},
		{`name oneOf previous.labels`, second},
		{`previous.labels contains name`, second},
		{`children contains "` + second + `"`, first},
		{`markers contains "` + first + `"`, second},
		{`markers notContains "` + first + `"`, first},
		{`previous.children contains "` + second + `"`, second},
		{`name contains "irs"`, first},
	} {
		page, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: tc.text, Fields: []string{}, IncludeTotal: true})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.id || page.Total == nil || *page.Total != 1 {
			t.Errorf("%s: %+v %v", tc.text, page, err)
		}
	}
	draftID := records.NewID()
	draft := &records.DraftView{ID: draftID, Revision: 1, Values: map[string]any{"labels": []any{"second"}}}
	for _, tc := range []struct {
		text, id string
		source   records.QuerySource
	}{
		{`name oneOf $source.labels`, second, records.QuerySource{Object: "Note", ID: draftID, DraftRevision: 1, Draft: draft}},
		{`labels contains $source.name`, first, records.QuerySource{Object: "Note", ID: second}},
	} {
		page, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: tc.text, Source: &tc.source})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.id {
			t.Errorf("%s: %+v %v", tc.text, page, err)
		}
	}
	for _, raw := range []string{
		`{"field":"rank","op":"oneOf","value":[42,43]}`,
		`{"field":"labels","op":"notContains","value":{"field":"name"}}`,
		`{"field":"name","op":"oneOf","value":{"field":"previous.labels"}}`,
	} {
		page, err := repo.Query(ctx, admin, "Note", records.Query{Filter: json.RawMessage(raw)})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != second {
			t.Errorf("%s: %+v %v", raw, page, err)
		}
	}
	for _, text := range []string{`rank oneOf []`, `rank oneOf [1]`, `labels contains "irs"`} {
		page, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: text})
		if err != nil || len(page.Items) != 0 {
			t.Errorf("%s: %+v %v", text, page, err)
		}
	}
	for _, text := range []string{`rank oneOf ["42"]`, `rank oneOf labels`, `labels contains 42`, `labels contains labels`, `markers contains "broken"`, `rank notContains 42`, `labels oneOf labels`} {
		if _, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: text}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("%s: %v", text, err)
		}
	}
	err := repo.run(ctx, admin, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name"}},
			{Action: "read", Scope: "own", Fields: []string{"labels", "markers"}},
		}}}
		for _, text := range []string{
			`labels contains name`, `not labels contains name`, `labels notContains "x"`, `name notOneOf labels`, `markers notContains "` + first + `"`,
			`labels isNull`, `not labels isNull`, `markers isNull`, `not markers isNull`,
		} {
			page, err := tx.queryPage("Note", records.Query{FilterText: text, CountOnly: true})
			if err != nil {
				return err
			}
			if page.Total == nil || *page.Total != 0 {
				t.Errorf("%s exposed hidden values: %+v", text, page)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestQueryProjectedMembers(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
 "fields":{"labels":{"type":"string_array"},"price":{"type":"decimal"},"previous":{"type":"relation"},
 "children":{"type":"relation_many"},"markers":{"type":"relation_many"}},
 "relations":{"previous":{"targets":["Note"]},"children":{"targets":["Note"],"inverseOf":"previous"},"markers":{"targets":["Note"]}}
 }`)}})
	add := func(values map[string]any) string {
		t.Helper()
		row, err := repo.Create(ctx, admin, "Note", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row.ID
	}
	parent := add(map[string]any{"name": "parent", "price": "150.00"})
	child := add(map[string]any{"name": "child", "price": "150", "previousId": parent})
	add(map[string]any{"name": "child2", "price": "150", "previousId": parent})
	other := add(map[string]any{"name": "other", "price": "175", "markers": []any{map[string]any{"id": child}}})
	check := func(q records.Query, want string) {
		t.Helper()
		q.IncludeTotal = true
		q.Fields = []string{"name"}
		page, err := repo.Query(ctx, admin, "Note", q)
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != want || page.Total == nil || *page.Total != 1 {
			t.Errorf("%+v => %+v %v", q, page, err)
		}
	}
	for _, text := range []string{`children.price contains 150`, `price oneOf children.price`, `children.price contains price`, `children.previous.name contains "parent"`, `not price notOneOf children.price`} {
		check(records.Query{FilterText: text}, parent)
	}
	check(records.Query{Filter: json.RawMessage(`{"op":"contains","field":"markers.price","value":"150.0"}`)}, other)
	check(records.Query{FilterText: `markers.previous.name contains "parent"`}, other)
	check(records.Query{FilterText: `previous.children.name contains "child2" and name = "child"`}, child)
	check(records.Query{FilterText: `markers.price notContains "150" and name = "parent"`}, parent)
	check(records.Query{FilterText: `name oneOf $source.markers.previous.name`, Source: &records.QuerySource{Object: "Note", ID: other}}, parent)
	draftID, newID := records.NewID(), records.NewID()
	draft := &records.DraftView{ID: draftID, Revision: 1, Values: map[string]any{"markers": []any{map[string]any{"id": newID}, map[string]any{"id": child}}}, Related: []records.Node{{Object: "Note", ID: newID, Values: map[string]any{"price": "175.00"}}}}
	source := &records.QuerySource{Object: "Note", ID: draftID, DraftRevision: 1, Draft: draft}
	check(records.Query{FilterText: `price oneOf $source.markers.price and name = "other"`, Source: source}, other)
	check(records.Query{FilterText: `price oneOf $source.markers.price and name = "parent"`, Source: source}, parent)
	for _, text := range []string{`markers.labels contains "value"`, `markers.children.name contains "x"`, `markers.price contains name`, `markers.previous.previous.name contains "x"`, `markers.price = 150`} {
		if _, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: text}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("%s: %v", text, err)
		}
	}
	// The collection subquery and its suffix both consume the query-wide join budget.
	four := strings.Repeat(`markers.previous.name contains "parent" and `, 3) + `markers.previous.name contains "parent"`
	check(records.Query{FilterText: four}, other)
	for _, text := range []string{four + ` and markers.price contains 150`, four + ` and previous.name = "parent"`} {
		if _, err := repo.Query(ctx, admin, "Note", records.Query{FilterText: text}); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted excessive joins %s: %v", text, err)
		}
	}
	err := repo.run(ctx, admin, func(tx *recordTx) error {
		if err := tx.allow("Note", "read"); err != nil {
			return err
		}
		tx.actor.SubjectID = records.NewID()
		tx.decisions["Note"] = metadata.RecordAccess{ObjectACL: metadata.ObjectACL{Grants: []metadata.RoleGrant{
			{Action: "read", Scope: "all", Fields: []string{"name", "markers"}},
			{Action: "read", Scope: "own", Fields: []string{"price", "children"}},
		}}}
		for _, tc := range []struct {
			query records.Query
			want  int64
		}{
			{records.Query{FilterText: "markers.0.price isNull", CountOnly: true}, 3},
			{records.Query{FilterText: "not markers.0.price = 0", CountOnly: true}, 3},
			{records.Query{FilterText: "markers.1.price isNull", CountOnly: true}, 4},
			{records.Query{FilterText: "name = $source.markers.0.name", Source: &records.QuerySource{Object: "Note", ID: other}, CountOnly: true}, 1},
			{records.Query{Filter: json.RawMessage(`{"expr":"IS_NULL($source.markers.0.price)","op":"eq","value":true}`), Source: &records.QuerySource{Object: "Note", ID: other}, CountOnly: true}, 0},
		} {
			page, err := tx.queryPage("Note", tc.query)
			if err != nil || page.Total == nil || *page.Total != tc.want {
				t.Errorf("%s %s: total %v, want %d, error %v", tc.query.FilterText, tc.query.Filter, page.Total, tc.want, err)
			}
		}
		for text, want := range map[string]int64{`markers.price contains 150`: 0, `markers.price notContains 150`: 4, `children.price notContains 150`: 0, `not children.price contains 150`: 0} {
			page, err := tx.queryPage("Note", records.Query{FilterText: text, CountOnly: true})
			if err != nil {
				return err
			}
			if page.Total == nil || *page.Total != want {
				t.Errorf("%s exposed hidden values: %+v", text, page)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
