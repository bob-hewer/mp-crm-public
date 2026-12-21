package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
)

func TestKanbanCardFieldRules(t *testing.T) {
	ctx := t.Context()
	repo, _, user := recordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{
		"fields":{
			"phase":{"type":"enum","settings":{"options":["new","done"]}},
			"closed":{"type":"boolean"},
			"note":{"type":"short_text","settings":{"rules":{"visible":[{"field":"closed","op":"eq","value":true}]}}},
			"due":{"type":"date","settings":{"rules":{"editable":[{"field":"closed","op":"eq","value":true}]}}}
		}}`)}})
	for _, name := range []string{"One", "Two"} {
		fCreate(t, repo, user, "Deal", map[string]any{"name": name, "phase": "new", "closed": true})
	}
	board := presentation.Board{Object: "Deal", GroupBy: "phase", Columns: []presentation.Column{{Value: "new"}},
		Query: records.Query{Fields: []string{"note", "due"}, Limit: 1}}
	for i := 0; i < 2; i++ {
		response, err := repo.Kanban(ctx, user, board)
		if err != nil || len(response.Columns) != 1 || len(response.Columns[0].Items) != 1 {
			t.Fatal(response, err)
		}
		column := response.Columns[0]
		row := column.Items[0]
		hidden, locked := row.RuleStates["note"].Visible, row.RuleStates["due"].Editable
		if hidden == nil || *hidden || locked == nil || *locked || len(row.Values) != 2 {
			t.Fatal("expected card rules without the unrequested predicate field", row)
		}
		if (i == 0) != (column.NextCursor != "") {
			t.Fatal("unexpected continuation", column.NextCursor)
		}
		board.Columns[0].Cursor = column.NextCursor
	}
}

func TestPresentationBoardAndAnalytics(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{
        "fields":{
            "phase":{"type":"enum","settings":{"options":["new","done"]}},
            "rank":{"type":"integer"},"price":{"type":"decimal"},
            "extended":{"type":"expression","settings":{"expressionTemplate":{"source":"{rank} * {price}"}}},
            "day":{"type":"date"}
        }}`)}})
	add := func(values map[string]any) records.Row {
		t.Helper()
		row, err := r.Create(ctx, p, "Deal", records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	late := add(map[string]any{"name": "Deal B", "phase": "new", "rank": 2, "price": "2.001", "day": "2027-01-03"})
	early := add(map[string]any{"name": "Deal A", "phase": "new", "rank": 1, "price": "1.001", "day": "2027-01-01"})
	add(map[string]any{"name": "Deal C", "phase": "done", "rank": 3})
	add(map[string]any{"name": "Deal D", "rank": 4})
	add(map[string]any{"name": "Excluded by search", "phase": "new", "rank": 1, "price": "900"})
	add(map[string]any{"name": "Deal excluded by filter", "phase": "new", "rank": 0, "price": "100"})
	deleted := add(map[string]any{"name": "Deal deleted", "phase": "new", "rank": 2, "price": "500"})
	if err := r.Delete(ctx, p, "Deal", deleted.ID, deleted.Version); err != nil {
		t.Fatal(err)
	}

	query := records.Query{Search: "Deal", FilterText: "rank > 0"}
	// A current-card widget includes only the named row and still respects
	// search, filters and the lifecycle. Its scope is not a table filter.
	card := presentation.Dataset{Object: "Deal", RecordID: early.ID, Query: query, Kind: "metric",
		Measures: []presentation.Measure{{Op: "count"}, {Op: "sum", Field: "price"}}}
	checkCard := func(want string) {
		t.Helper()
		data, err := r.Analytics(ctx, p, card)
		raw, _ := json.Marshal(data.Groups)
		if err != nil || len(data.Groups) != 1 || data.Groups[0].Drilldown != nil || !strings.Contains(string(raw), want) {
			t.Fatal(string(raw), err)
		}
	}
	checkCard(`"values":[1,"1.001"]`)
	card.Query.FilterText = "rank > 1"
	checkCard(`"values":[0,"0"]`)
	card.Query, card.RecordID = query, deleted.ID
	checkCard(`"values":[0,"0"]`)
	card.Kind, card.RecordID, card.Query.Fields, card.Measures = "records", late.ID, []string{"name"}, nil
	rows, err := r.Analytics(ctx, p, card)
	if err != nil || rows.Records == nil || len(rows.Records.Items) != 1 || rows.Records.Items[0].ID != late.ID {
		t.Fatal(rows, err)
	}
	board := presentation.Board{Object: "Deal", GroupBy: "phase", Query: query, Columns: []presentation.Column{{Value: "new"}, {Value: "done"}, {Value: nil}}}
	board.Query.Fields = []string{"name"}
	board.Query.Sort = []records.QuerySort{{Field: "rank"}}
	board.Query.Limit = 1
	page, err := r.Kanban(ctx, p, board)
	if err != nil || len(page.Columns) != 3 || !slices.Contains(page.Scope.Objects, "Deal") || page.Scope.Revision == "" || page.Scope.Cursor < 1 {
		t.Fatal(page, err)
	}
	for i, want := range []int64{2, 1, 1} {
		col := page.Columns[i]
		if len(col.Items) != 1 || col.Total == nil || *col.Total != want || len(col.Items[0].Values) != 1 || (col.NextCursor != "") != (want > 1) {
			t.Fatalf("column %d: %+v", i, col)
		}
	}
	if page.Columns[0].Items[0].ID != early.ID {
		t.Fatal("column order", page)
	}
	board.Columns = board.Columns[:1]
	board.Columns[0].Cursor = page.Columns[0].NextCursor
	page, err = r.Kanban(ctx, p, board)
	if err != nil || len(page.Columns) != 1 || len(page.Columns[0].Items) != 1 || page.Columns[0].Items[0].ID != late.ID || *page.Columns[0].Total != 2 {
		t.Fatal(page, err)
	}
	board.Columns[0].Value = "done"
	if _, err = r.Kanban(ctx, p, board); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("cursor across columns", err)
	}

	chart := presentation.Dataset{Object: "Deal", Kind: "chart", Query: query, GroupBy: []string{"phase"}, Measures: []presentation.Measure{
		{Op: "count"}, {Op: "count", Field: "price"}, {Op: "sum", Field: "price"}, {Op: "avg", Field: "price"},
		{Op: "min", Field: "day"}, {Op: "max", Field: "rank"}, {Op: "sum", Field: "extended"},
	}}
	data, err := r.Analytics(ctx, p, chart)
	if err != nil || len(data.Groups) != 3 {
		t.Fatal(data, err)
	}
	for _, g := range data.Groups {
		if g.Drilldown == nil {
			t.Fatal("missing chart drilldown", g)
		}
		detail, err := r.Query(ctx, p, "Deal", *g.Drilldown)
		if err != nil || int64(len(detail.Items)) != g.Values[0] {
			t.Fatalf("drilldown %+v page %+v err %v", g, detail, err)
		}
		if g.Keys[0] == "new" && !reflect.DeepEqual(g.Values, []any{int64(2), int64(2), "3.002", "1.501", "2027-01-01", "2", "5.003"}) {
			t.Fatal(g)
		}
		if g.Keys[0] == "done" && (g.Values[1] != int64(0) || g.Values[2] != "0" || g.Values[3] != nil || g.Values[4] != nil) {
			t.Fatal("empty values", g)
		}
	}
	chart.Kind = "metric"
	chart.GroupBy = nil
	data, err = r.Analytics(ctx, p, chart)
	if err != nil || len(data.Groups) != 1 || data.Groups[0].Values[0] != int64(4) || data.Groups[0].Values[2] != "3.002" {
		t.Fatal(data, err)
	}
	chart.Measures = []presentation.Measure{{Op: "avg", Field: "phase"}}
	if _, err = r.Analytics(ctx, p, chart); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("averaged text", err)
	}
	list := presentation.Dataset{Object: "Deal", Kind: "records", Query: query}
	list.Query.Fields = []string{"rank"}
	list.Query.Limit = 2
	data, err = r.Analytics(ctx, p, list)
	if err != nil || data.Records == nil || data.Records.NextCursor == "" || len(data.Records.Items) != 2 || len(data.Records.Items[0].Values) != 1 {
		t.Fatal(data, err)
	}

	feed := presentation.Dataset{Object: "Deal", Kind: "activity", Query: query}
	feed.Query.Limit = 2
	data, err = r.Analytics(ctx, p, feed)
	if err != nil || data.Activity == nil || len(data.Activity.Items) != 2 || data.Activity.NextBefore == 0 {
		t.Fatal(data, err)
	}
	feed.Before = data.Activity.NextBefore
	data, err = r.Analytics(ctx, p, feed)
	if err != nil || data.Activity == nil || len(data.Activity.Items) != 2 || data.Activity.Items[1].ID != late.ID || data.Activity.NextBefore != 0 {
		t.Fatal(data, err)
	}

	move := `{"object":"Deal","id":"` + late.ID + `","version":1,"groupBy":"phase","value":"done","orderField":"rank","order":5}`
	for range 2 {
		row := viewMove(t, r, p, "kanban", move, "drag", nil)
		if row.Version != 2 || row.Values["phase"] != "done" || row.Values["rank"] != float64(5) {
			t.Fatal(row)
		}
	}
	viewMove(t, r, p, "kanban", strings.Replace(move, "5}", "6}", 1), "drag", records.ErrReplayKeyConflict)
	viewMove(t, r, p, "kanban", move, "other", records.ErrVersionConflict)
}

func TestPresentationSharesVirtualRollup(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Project.json": {Data: []byte(`{"fields":{
			"items":{"type":"relation_many"},"budget":{"type":"currency"},
			"total":{"type":"rollup","settings":{"calculation":{"path":"items.amount","aggregate":"sum"}}}
		},"relations":{"items":{"targets":["Item"],"inverseOf":"project"}}}`)},
		"definition/objects/Item.json": {Data: []byte(`{"fields":{
			"project":{"type":"relation"},"amount":{"type":"decimal"}
		},"relations":{"project":{"targets":["Project"]}}}`)},
	})
	for range 3 {
		project := fCreate(t, repo, p, "Project", map[string]any{"name": "Project", "budgetValue": "10", "budgetCurrency": "EUR"})
		for range 5 {
			fCreate(t, repo, p, "Item", map[string]any{"name": "Line", "projectId": project.ID, "amount": "2"})
		}
	}

	// Aliases alone can disappear during planning. Count actual child scans
	// independently of the chosen index, join strategy and subplan numbering.
	type node struct {
		Relation string `json:"Relation Name"`
		Loops    int    `json:"Actual Loops"`
		Type     string `json:"Node Type"`
		Plans    []node
	}
	check := func(d presentation.Dataset, wantScans int, want ...any) {
		t.Helper()
		page, err := repo.Analytics(ctx, p, d)
		if err != nil || len(page.Groups) != 1 || !reflect.DeepEqual(page.Groups[0].Values, want) {
			t.Fatal(page, err)
		}
		var explain []struct{ Plan node }
		err = repo.run(ctx, p, func(tx *recordTx) error {
			q := d.Query
			q.Limit = records.DefaultPageSize
			plan, err := tx.viewPlan(d.Object, q)
			if err != nil {
				return err
			}
			sql, _, err := tx.analyticsSQL(d, &plan)
			if err != nil {
				return err
			}
			return tx.QueryRow(ctx, "EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) "+sql, plan.args...).Scan(&explain)
		})
		if err != nil || len(explain) != 1 {
			t.Fatal(explain, err)
		}
		scans := 0
		var visit func(node)
		visit = func(n node) {
			if n.Relation == schema.ObjectTable("Item") {
				scans += n.Loops
			}
			if wantScans == 0 && n.Type == "CTE Scan" {
				t.Error("stored measures materialized the selection")
			}
			for _, child := range n.Plans {
				visit(child)
			}
		}
		visit(explain[0].Plan)
		if scans != wantScans {
			t.Errorf("%v grouped by %v: %d item scans, want %d", d.Measures, d.GroupBy, scans, wantScans)
		}
	}
	d := presentation.Dataset{Object: "Project", Kind: "metric", Measures: []presentation.Measure{
		{Op: "sum", Field: "total"}, {Op: "avg", Field: "total"}, {Op: "min", Field: "total"}, {Op: "max", Field: "total"},
	}}
	check(d, 3, "30", "10", "10", "10")
	d.Measures = d.Measures[1:2]
	check(d, 3, "10")
	d.Kind, d.GroupBy = "chart", []string{"total"}
	d.Measures[0].Op = "sum"
	check(d, 3, "30")
	d.Kind, d.GroupBy = "metric", nil
	d.Measures = []presentation.Measure{{Op: "count", Field: "budgetValue"}, {Op: "avg", Field: "budgetValue"}}
	if _, err := repo.Analytics(ctx, p, d); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("count must not allow a subsequent average across currencies", err)
	}
	d.Kind, d.GroupBy = "chart", []string{"budgetCurrency"}
	check(d, 0, int64(3), "10")
}

func TestPresentationRelationTotals(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Order.json":   {Data: []byte(`{"fields":{"members":{"type":"parent_many"}},"relations":{"members":{"targets":["Contact","Order"]}}}`)},
		"definition/objects/Contact.json": {Data: []byte(`{"fields":{"price":{"type":"decimal"},"active":{"type":"boolean"},"phase":{"type":"enum","settings":{"options":["new","done"]}},"day":{"type":"date"},"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)},
	})
	p := discussionMember(t, r, admin, "metric.reader")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Viewer", "key": "viewer", "users": []any{map[string]any{"id": p.SubjectID}}})
	contact := func(price, owner string) records.Row {
		return fCreate(t, r, admin, "Contact", map[string]any{"name": "Name", "ownerId": owner, "price": price, "day": "2026-03-11", "active": true, "phase": "new"})
	}
	closed, open := contact("420", admin.SubjectID), contact("0.001", p.SubjectID)
	contact("1500", p.SubjectID)
	other := fCreate(t, r, admin, "Order", map[string]any{"name": "Second"})
	order := fCreate(t, r, admin, "Order", map[string]any{"name": "First", "members": []any{
		map[string]any{"id": closed.ID, "parentType": "Contact"}, map[string]any{"id": open.ID, "parentType": "Contact"},
		map[string]any{"id": other.ID, "parentType": "Order"},
	}})
	grant := func(object, scope, owner string, fields, attrs map[string]metadata.AccessLevel) {
		t.Helper()
		policy := records.ObjectACL{OwnerField: owner, Grants: []records.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: scope, FieldAccess: fields, AttributeAccess: attrs},
		}}
		if err := r.publishACL(ctx, admin, object, policy); err != nil {
			t.Fatal(err)
		}
	}
	grant("Order", "all", "", nil, nil)
	grant("Contact", "own", "owner", nil, nil)
	// A linked row can be unreadable, and a readable row can be unrelated.
	source := &presentation.Membership{Target: presentation.Target{Object: "Order", ID: order.ID, Version: order.Version}, Field: "members"}
	board := presentation.Board{Object: "Contact", GroupBy: "phase", MembersOf: source, Query: records.Query{Fields: []string{}, FilterText: "active = true"}, Columns: []presentation.Column{{Value: "new"}, {Value: "done"}}}
	calendar := presentation.Calendar{From: "2026-03-01", To: "2026-04-01", TimeZone: "UTC", Sources: []presentation.Source{{
		Object: "Contact", StartField: "day", MembersOf: source, Query: records.Query{IncludeTotal: true},
	}}}
	checkViews := func(want error) {
		t.Helper()
		lanes, err := r.Kanban(ctx, p, board)
		if !errors.Is(err, want) || want == nil && (len(lanes.Columns) != 2 || *lanes.Columns[0].Total != 1 || *lanes.Columns[1].Total != 0 ||
			lanes.Columns[0].Items[0].ID != open.ID || !slices.Equal(lanes.Scope.Objects, []string{"Contact", "Order"})) {
			t.Fatal("related board", lanes, err)
		}
		events, err := r.Calendar(ctx, p, calendar)
		if !errors.Is(err, want) || want == nil && (len(events.Items) != 1 || *events.Sources[0].Total != 1 ||
			events.Items[0].Row.ID != open.ID || !slices.Equal(events.Scope.Objects, []string{"Contact", "Order"})) {
			t.Fatal("related calendar", events, err)
		}
	}
	checkViews(nil)
	source.Version++
	checkViews(records.ErrVersionConflict)
	source.Version--
	base := `{"object":"Contact","membersOf":{"object":"Order","id":"` + order.ID + `","field":"members","version":1},`
	body := base + `"kind":"metric","measures":[{"op":"count"},{"op":"sum","field":"price"},{"op":"count","field":"price"}]}`
	page := base + `"kind":"records","query":{"fields":[],"includeAvatar":false,"includeTotal":true,"limit":200}}`
	route, ok := recordhttp.Match("/presentation/analytics")
	if !ok {
		t.Fatal("analytics route")
	}
	handler := recordhttp.Handler{Repository: r, Snapshot: r.snapshot}
	run := func(raw string, wantErr error) presentation.DatasetPage {
		t.Helper()
		req := httptest.NewRequest("POST", "/presentation/analytics", strings.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		result, err := handler.Execute(httptest.NewRecorder(), req, p, route)
		if !errors.Is(err, wantErr) {
			t.Fatalf("relation dataset returned %v, want %v", err, wantErr)
		}
		if wantErr != nil {
			return presentation.DatasetPage{}
		}
		got := result.Body.(presentation.DatasetPage)
		if result.Status != 200 || !slices.Equal(got.Scope.Objects, []string{"Contact", "Order"}) {
			t.Fatal(result)
		}
		return got
	}
	request := func(raw string, wantErr error, want ...any) {
		t.Helper()
		got := run(raw, wantErr)
		if wantErr != nil {
			return
		}
		if len(got.Groups) != 1 || !reflect.DeepEqual(got.Groups[0].Values, want) {
			t.Fatal(got)
		}
		wire, err := json.Marshal(got)
		if err != nil || strings.Contains(string(wire), "drilldown") || !strings.Contains(string(wire), `"keys":[]`) {
			t.Fatal("a record query cannot replay a membership restriction", string(wire), err)
		}
	}
	request(body, nil, int64(1), "0.001", int64(1))
	lanesQuery := strings.Replace(body, `"kind":"metric"`, `"kind":"chart","groupBy":["phase"]`, 1)
	totals := run(lanesQuery, nil)
	if len(totals.Groups) != 1 || !reflect.DeepEqual(totals.Groups[0].Keys, []any{"new"}) ||
		!reflect.DeepEqual(totals.Groups[0].Values, []any{int64(1), "0.001", int64(1)}) || totals.Groups[0].Drilldown != nil {
		t.Fatal("board totals must exclude hidden and unrelated members", totals)
	}
	run(strings.Replace(lanesQuery, `"version":1`, `"version":2`, 1), records.ErrVersionConflict)
	if len(run(strings.Replace(lanesQuery, `"kind":"chart"`, `"kind":"chart","query":{"search":"Unmatched"}`, 1), nil).Groups) != 0 {
		t.Fatal("search must narrow the board aggregate")
	}
	rows := run(page, nil).Records
	if rows == nil || rows.Total == nil || *rows.Total != 1 || rows.NextCursor != "" || len(rows.Items) != 1 ||
		rows.Items[0].ID != open.ID || rows.Items[0].Version != open.Version || rows.Items[0].Values == nil || len(rows.Items[0].Values) != 0 {
		t.Fatal("only readable member identities", rows)
	}
	run(strings.Replace(page, `"version":1`, `"version":2`, 1), records.ErrVersionConflict)
	run(strings.Replace(page, `"fields":[],`, "", 1), records.ErrInvalid)
	run(strings.Replace(page, `"fields":[]`, `"fields":[],"filter":{"field":"missing","op":"isNull"}`, 1), records.ErrInvalid)
	request(strings.Replace(body, `"version":1`, `"version":2`, 1), records.ErrVersionConflict)
	request(strings.Replace(body, `"kind":"metric"`, `"kind":"metric","query":{"filterText":"price > 5"}`, 1), nil, int64(0), "0", int64(0))
	grant("Contact", "all", "owner", map[string]metadata.AccessLevel{"price": metadata.AccessOwn}, nil)
	request(body, nil, int64(2), "0.001", int64(1))
	prices := strings.Replace(page, `"fields":[]`, `"fields":["price"],"sort":[{"field":"price","desc":true}]`, 1)
	rows = run(prices, nil).Records
	if len(rows.Items) != 2 || rows.Items[0].ID != open.ID || rows.Items[0].Values["price"] != "0.001" ||
		rows.Items[1].ID != closed.ID || len(rows.Items[1].Values) != 0 {
		t.Fatal("sort and projection must mask restricted values", rows)
	}
	grant("Contact", "all", "owner", map[string]metadata.AccessLevel{"price": metadata.AccessNone}, nil)
	request(body, records.ErrInvalid)
	run(prices, records.ErrInvalid)
	grant("Contact", "all", "owner", nil, nil)
	board.Manual, board.Query.Limit = true, 1
	calendar.Sources[0].Query.Limit = 1
	lanes, err := r.Kanban(ctx, p, board)
	if err != nil || len(lanes.Columns) != 2 || lanes.Columns[0].NextCursor == "" || *lanes.Columns[0].Total != 2 {
		t.Fatal("related manual page", lanes, err)
	}
	events, err := r.Calendar(ctx, p, calendar)
	if err != nil || len(events.Sources) != 1 || events.Sources[0].NextCursor == "" || *events.Sources[0].Total != 2 {
		t.Fatal("related events page", events, err)
	}
	board.Columns[0].Cursor = lanes.Columns[0].NextCursor
	calendar.Sources[0].Query.Cursor = events.Sources[0].NextCursor
	if next, err := r.Kanban(ctx, p, board); err != nil || len(next.Columns[0].Items) != 1 || next.Columns[0].Items[0].ID == lanes.Columns[0].Items[0].ID {
		t.Fatal("board continuation", next, err)
	}
	if next, err := r.Calendar(ctx, p, calendar); err != nil || len(next.Items) != 1 || next.Items[0].Row.ID == events.Items[0].Row.ID {
		t.Fatal("calendar continuation", next, err)
	}
	board.MembersOf, calendar.Sources[0].MembersOf = nil, nil
	checkViews(records.ErrInvalid)
	board.MembersOf, calendar.Sources[0].MembersOf = source, source
	filtered := strings.Replace(page, `"fields":[]`, `"fields":[],"search":"Nam","filter":{"field":"price","op":"gt","value":"5"}`, 1)
	rows = run(filtered, nil).Records
	if *rows.Total != 1 || len(rows.Items) != 1 || rows.Items[0].ID != closed.ID {
		t.Fatal("filter must narrow membership", rows)
	}
	rows = run(strings.Replace(filtered, `"Nam"`, `"Unmatched"`, 1), nil).Records
	if *rows.Total != 0 || len(rows.Items) != 0 {
		t.Fatal("search must narrow filtered members", rows)
	}
	for _, key := range []string{"membersIds", "membersParentTypes"} {
		grant("Order", "all", "", nil, map[string]metadata.AccessLevel{key: metadata.AccessNone})
		request(body, records.ErrForbidden)
		run(page, records.ErrForbidden)
		checkViews(records.ErrForbidden)
	}
	grant("Order", "all", "", map[string]metadata.AccessLevel{"members": metadata.AccessNone}, nil)
	request(body, records.ErrForbidden)
	run(page, records.ErrForbidden)
	checkViews(records.ErrForbidden)
	grant("Order", "own", "", nil, nil)
	request(body, records.ErrNotFound)
	run(page, records.ErrNotFound)
	checkViews(records.ErrNotFound)
}

func TestPresentationRelationTotalsAcrossPages(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Project.json": {Data: []byte(`{"fields":{"items":{"type":"relation_many"},"extras":{"type":"relation_many"}},"relations":{"items":{"targets":["Item"],"inverseOf":"project"},"extras":{"targets":["Item"]}}}`)},
		"definition/objects/Item.json":    {Data: []byte(`{"fields":{"project":{"type":"relation"},"amount":{"type":"decimal"}},"relations":{"project":{"targets":["Project"]}}}`)},
	})
	project := fCreate(t, r, p, "Project", map[string]any{"name": "Project"})
	item := func(amount string) records.Row {
		return fCreate(t, r, p, "Item", map[string]any{"name": "Line", "projectId": project.ID, "amount": amount})
	}
	for range records.MaxRequestRecords {
		item("0.001")
	}
	extra := item("1.234")
	deleted := item("100")
	if err := r.Delete(ctx, p, "Item", deleted.ID, deleted.Version); err != nil {
		t.Fatal(err)
	}
	project, err := r.Get(ctx, p, "Project", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	source := presentation.Membership{Target: presentation.Target{Object: "Project", ID: project.ID, Version: project.Version}, Field: "items"}
	d := presentation.Dataset{Object: "Item", Kind: "metric", MembersOf: &source,
		Measures: []presentation.Measure{{Op: "count"}, {Op: "sum", Field: "amount"}, {Op: "max", Field: "amount"}}}
	result, err := r.Analytics(ctx, p, d)
	if err != nil || len(result.Groups) != 1 || !reflect.DeepEqual(result.Groups[0].Values, []any{int64(201), "1.434", "1.234"}) {
		t.Fatal(result, err)
	}
	list := presentation.Dataset{Object: "Item", Kind: "records", MembersOf: &source, Query: records.Query{
		Fields: []string{}, Sort: []records.QuerySort{{Field: "amount", Desc: true}}, Limit: 200, IncludeTotal: true,
	}}
	first, err := r.Analytics(ctx, p, list)
	if err != nil || first.Records == nil || first.Records.Total == nil || *first.Records.Total != 201 ||
		len(first.Records.Items) != 200 || first.Records.Items[0].ID != extra.ID || first.Records.NextCursor == "" {
		t.Fatal(first, err)
	}
	list.Query.Cursor = first.Records.NextCursor
	list.Query.IncludeTotal = false
	second, err := r.Analytics(ctx, p, list)
	if err != nil || second.Records == nil || second.Records.Total != nil || len(second.Records.Items) != 1 || second.Records.NextCursor != "" ||
		slices.ContainsFunc(first.Records.Items, func(row records.Row) bool { return row.ID == second.Records.Items[0].ID }) {
		t.Fatal(second, err)
	}
	other := fCreate(t, r, p, "Project", map[string]any{"name": "Other"})
	for _, alt := range []*presentation.Membership{
		nil,
		{Target: source.Target, Field: "extras"},
		{Target: presentation.Target{Object: "Project", ID: other.ID, Version: other.Version}, Field: "items"},
	} {
		mismatch := list
		mismatch.MembersOf = alt
		if _, err := r.Analytics(ctx, p, mismatch); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("cursor reused outside its original relation", alt, err)
		}
	}
	renamed, err := r.Update(ctx, p, "Project", project.ID, records.Change{Version: project.Version, Values: map[string]any{"name": "Revised"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.Analytics(ctx, p, list); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("source changed between pages", err)
	}
	source.Version = renamed.Version
	if _, err := r.Analytics(ctx, p, list); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("cursor reused across source versions", err)
	}
	d.Object = "Project"
	d.Measures = []presentation.Measure{{Op: "count"}}
	if _, err := r.Analytics(ctx, p, d); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("wrong target type", err)
	}
	source = presentation.Membership{Target: presentation.Target{Object: "Item", ID: extra.ID, Version: extra.Version}, Field: "project"}
	if _, err := r.Analytics(ctx, p, d); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("singular endpoint", err)
	}
}

func viewMove(t *testing.T, r *RecordRepository, p iam.Principal, mode, body, key string, want error) records.Row {
	t.Helper()
	path := "/presentation/" + mode + "/move"
	route, ok := recordhttp.Match(path)
	if !ok || !route.BrowserOnly() {
		t.Fatal(route)
	}
	req := httptest.NewRequest("POST", path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Idempotency-Key", key)
	h := recordhttp.Handler{Repository: r, Snapshot: r.snapshot}
	result, err := h.Execute(httptest.NewRecorder(), req, p, route)
	if !errors.Is(err, want) {
		t.Fatalf("%s: %v, want %v", path, err, want)
	}
	if want != nil {
		return records.Row{}
	}
	var row records.Row
	if result.Status != 200 || json.Unmarshal(result.Body.(json.RawMessage), &row) != nil {
		t.Fatal(result)
	}
	return row
}

func TestPresentationCalendar(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Visit.json":   {Data: []byte(`{"fields":{"starts":{"type":"datetime"},"ends":{"type":"datetime"},"color":{"type":"short_text"}}}`)},
		"definition/objects/Holiday.json": {Data: []byte(`{"fields":{"starts":{"type":"date"},"ends":{"type":"date"}}}`)},
		"definition/objects/Leave.json": {Data: []byte(`{"fields":{"starts":{"type":"date"},"ends":{"type":"date"}},
			"settings":{"scheduleStartField":"starts","scheduleEndField":"ends"}}`)},
	})
	add := func(object, start, end string) records.Row {
		t.Helper()
		v := map[string]any{"name": "Scheduled", "starts": start}
		if end != "" {
			v["ends"] = end
		}
		if object == "Visit" {
			v["color"] = "green"
		}
		row, err := r.Create(ctx, p, object, records.Change{Values: v})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	// New York has a 23-hour Sunday on 2026-03-08.
	add("Visit", "2026-03-07T22:00:00Z", "2026-03-08T05:00:00Z")
	overlap := add("Visit", "2026-03-08T04:30:00Z", "2026-03-08T05:00:01Z")
	last := add("Visit", "2026-03-09T03:59:59Z", "")
	add("Visit", "2026-03-08T10:00:00Z", "2026-03-08T09:00:00Z")
	add("Visit", "2026-03-08T10:00:00Z", "2026-03-08T10:00:00Z")
	add("Visit", "2026-03-09T04:00:00Z", "")
	add("Holiday", "2026-03-07", "2026-03-08")
	holiday := add("Holiday", "2026-03-08", "2026-03-09")
	add("Holiday", "2026-03-09", "")
	cal := presentation.Calendar{From: "2026-03-08", To: "2026-03-09", TimeZone: "America/New_York", Sources: []presentation.Source{
		{Object: "Holiday", StartField: "starts", EndField: "ends", TitleField: "name"},
		{Object: "Visit", StartField: "starts", EndField: "ends", ColorField: "color", Query: records.Query{Limit: 1, IncludeTotal: true}},
	}}
	page, err := r.Calendar(ctx, p, cal)
	if err != nil || len(page.Items) != 2 || page.Items[0].Row.ID != overlap.ID || page.Items[0].AllDay || page.Items[0].Row.Values["color"] != "green" || len(page.Items[0].Row.Values) != 3 || !page.Items[1].AllDay || page.Items[1].Row.ID != holiday.ID || page.Items[1].Row.Values["starts"] != "2026-03-08" {
		t.Fatal(page, err)
	}
	if page.Sources[1].NextCursor == "" || *page.Sources[1].Total != 2 || len(page.Scope.Objects) != 2 {
		t.Fatal(page)
	}
	cal.Sources = cal.Sources[1:]
	cal.Sources[0].Query.Cursor = page.Sources[1].NextCursor
	page, err = r.Calendar(ctx, p, cal)
	if err != nil || len(page.Items) != 1 || page.Items[0].Row.ID != last.ID {
		t.Fatal(page, err)
	}
	cal.TimeZone = "UTC"
	if _, err = r.Calendar(ctx, p, cal); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("stale range cursor", err)
	}
	move := `{"object":"Visit","id":"` + last.ID + `","version":1,"startField":"starts","start":"2026-03-08T04:00:00-04:00","endField":"ends","end":"2026-03-08T06:00:00-04:00"}`
	viewMove(t, r, p, "calendar", strings.Replace(move, "T06:", "T03:", 1), "resize", records.ErrInvalid)
	row := viewMove(t, r, p, "calendar", move, "resize", nil)
	if row.Values["starts"] != "2026-03-08T08:00:00Z" || row.Values["ends"] != "2026-03-08T10:00:00Z" || row.Version != 2 {
		t.Fatal(row)
	}
	viewMove(t, r, p, "calendar", move, "second", records.ErrVersionConflict)
	move = `{"object":"Holiday","id":"` + holiday.ID + `","version":1,"startField":"starts","start":"2026-03-09","endField":"ends","end":"2026-03-10"}`
	row = viewMove(t, r, p, "calendar", move, "day", nil)
	if row.Values["starts"] != "2026-03-09" || row.Values["ends"] != "2026-03-10" {
		t.Fatal(row)
	}

	// Mapped civil end dates include the final day. Check overlap before
	// paging and the move API's conversion of an exclusive one-day range.
	lastDay := add("Leave", "2026-03-07", "2026-03-08")
	oneDay := add("Leave", "2026-03-08", "2026-03-08")
	add("Leave", "2026-03-09", "2026-03-09")
	cal.Sources = []presentation.Source{{Object: "Leave", StartField: "starts", EndField: "ends",
		Query: records.Query{Limit: 1, IncludeTotal: true}}}
	page, err = r.Calendar(ctx, p, cal)
	if err != nil || len(page.Items) != 1 || page.Items[0].Row.ID != lastDay.ID || page.Sources[0].Total == nil || *page.Sources[0].Total != 2 || page.Sources[0].NextCursor == "" {
		t.Fatal(page, err)
	}
	cal.Sources[0].Query.Cursor = page.Sources[0].NextCursor
	page, err = r.Calendar(ctx, p, cal)
	if err != nil || len(page.Items) != 1 || page.Items[0].Row.ID != oneDay.ID || page.Items[0].Row.Values["ends"] != "2026-03-08" {
		t.Fatal(page, err)
	}
	move = `{"object":"Leave","id":"` + oneDay.ID + `","version":1,"startField":"starts","start":"2026-03-09","endField":"ends","end":"2026-03-10"}`
	row = viewMove(t, r, p, "calendar", move, "inclusive", nil)
	if row.Values["starts"] != "2026-03-09" || row.Values["ends"] != "2026-03-09" {
		t.Fatal(row)
	}
}

func TestPresentationCalendarDuration(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Visit.json": {Data: []byte(`{"fields":{
		"starts":{"type":"datetime"},"ends":{"type":"datetime"},"whole":{"type":"boolean"},
		"seconds":{"type":"duration"},"privateSeconds":{"type":"integer","settings":{"query":{"filter":false}}}
	}}`)}})
	add := func(start, end string, seconds int, allDay bool) records.Row {
		t.Helper()
		values := map[string]any{"name": "Visit", "starts": start, "whole": allDay, "seconds": json.Number(fmt.Sprint(seconds))}
		if end != "" {
			values["ends"] = end
		}
		return fCreate(t, repo, p, "Visit", values)
	}
	// At midnight after the spring shift, one full day has ended but
	// 86400 elapsed seconds since the previous midnight still overlap.
	add("2026-03-08T05:00:00Z", "", 86400, true)
	timed := add("2026-03-08T05:00:00Z", "", 86400, false)
	add("2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z", 172800, true)
	whole := add("2026-03-09T04:00:00Z", "", 86400, true)
	cal := presentation.Calendar{From: "2026-03-09", To: "2026-03-10", TimeZone: "America/New_York",
		Sources: []presentation.Source{{Object: "Visit", StartField: "starts", EndField: "ends", DurationField: "seconds",
			AllDayField: "whole", Query: records.Query{Limit: 1, IncludeTotal: true}}}}
	page, err := repo.Calendar(ctx, p, cal)
	if err != nil || len(page.Items) != 1 || page.Items[0].Row.ID != timed.ID || page.Items[0].AllDay ||
		page.Sources[0].Total == nil || *page.Sources[0].Total != 2 || page.Sources[0].NextCursor == "" {
		t.Fatal(page, err)
	}
	cal.Sources[0].Query.Cursor = page.Sources[0].NextCursor
	page, err = repo.Calendar(ctx, p, cal)
	if err != nil || len(page.Items) != 1 || page.Items[0].Row.ID != whole.ID || !page.Items[0].AllDay {
		t.Fatal(page, err)
	}
	cal.Sources[0].Query.Cursor = ""
	cal.Sources[0].DurationField = "privateSeconds"
	if _, err := repo.Calendar(ctx, p, cal); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("filter permission required", err)
	}
	move := `{"object":"Visit","id":"` + whole.ID + `","version":1,"startField":"starts","start":"2026-03-08T05:00:00Z",
		"durationField":"seconds","end":"2026-03-09T04:00:00Z","dayZone":"America/New_York"}`
	viewMove(t, repo, p, "calendar", strings.Replace(move, "T04:", "T05:", 1), "wrongDay", records.ErrInvalid)
	row := viewMove(t, repo, p, "calendar", move, "wholeDay", nil)
	if fmt.Sprint(row.Values["seconds"]) != "86400" || row.Values["ends"] != nil || row.Values["starts"] != "2026-03-08T05:00:00Z" {
		t.Fatal(row)
	}
}

func TestPresentationPermissions(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{
        "fields":{"owner":{"type":"relation"},"price":{"type":"decimal"},"due":{"type":"date","settings":{"presentation":{"detail":false}}},"secret":{"type":"short_text"},
        "phase":{"type":"enum","settings":{"options":["new","done"],"presentation":{"detail":false}}},
        "doubled":{"type":"expression","settings":{"expressionTemplate":{"source":"{price} * 2"}}}},
        "relations":{"owner":{"targets":["User"]}}
    }`)}})
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, p, "Reader", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role, err := r.Create(ctx, p, "Role", records.Change{Values: map[string]any{"key": "seller", "name": "Seller", "users": []any{map[string]any{"id": actor.SubjectID}}}})
	if err != nil {
		t.Fatal(err)
	}
	var ownDeal string
	for i, id := range []string{actor.SubjectID, p.SubjectID} {
		deal, err := r.Create(ctx, p, "Deal", records.Change{Values: map[string]any{
			"name": "Name", "ownerId": id, "price": []string{"1.23", "999.99"}[i], "due": "2026-10-10", "phase": "new", "secret": "private",
		}})
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			ownDeal = deal.ID
		}
	}
	rights := map[string]metadata.AccessLevel{"price": metadata.AccessOwn, "doubled": metadata.AccessOwn, "secret": metadata.AccessNone, "due": metadata.AccessOwn, "phase": metadata.AccessOwn}
	grant := records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: rights}
	publish := func(extra ...records.RoleGrant) {
		t.Helper()
		if err := r.publishACL(ctx, p, "Deal", records.ObjectACL{OwnerField: "owner", Grants: append([]records.RoleGrant{grant}, extra...)}); err != nil {
			t.Fatal(err)
		}
	}
	publish()
	// A field hidden on the form is still available for authorized
	// validation. Denied data must disappear in both the table and card.
	list, err := r.Query(ctx, actor, "Deal", records.Query{Fields: []string{"name", "due", "price"}, Limit: 2})
	if err != nil || len(list.Items) != 2 {
		t.Fatal(list, err)
	}
	for _, item := range list.Items {
		detail, err := r.Get(ctx, actor, "Deal", item.ID)
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range []records.Row{item, detail} {
			_, price := row.Values["price"]
			_, due := row.Values["due"]
			if price != (row.ID == ownDeal) || due != price || price && (row.Values["price"] != "1.23" || row.Values["due"] != "2026-10-10") {
				t.Fatal("incorrect scoped editor values", row)
			}
		}
	}
	feed := presentation.Dataset{Object: "Deal", Kind: "activity"}
	if _, err := r.Analytics(ctx, actor, feed); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing feed grant", err)
	}
	publish(records.RoleGrant{RoleID: role.ID, Action: "read_feed", Scope: "own"})
	activity, err := r.Analytics(ctx, actor, feed)
	if err != nil || activity.Activity == nil || len(activity.Activity.Items) != 1 {
		t.Fatal("owned activity", activity, err)
	}
	d := presentation.Dataset{Object: "Deal", Kind: "metric", Measures: []presentation.Measure{{Op: "count"}, {Op: "sum", Field: "price"}, {Op: "count", Field: "price"}}}
	out, err := r.Analytics(ctx, actor, d)
	if err != nil || len(out.Groups) != 1 || !reflect.DeepEqual(out.Groups[0].Values, []any{int64(2), "1.23", int64(1)}) {
		t.Fatal(out, err)
	}
	d.Measures = append(d.Measures, presentation.Measure{Op: "avg", Field: "doubled"}, presentation.Measure{Op: "count", Field: "doubled"})
	out, err = r.Analytics(ctx, actor, d)
	if err != nil || len(out.Groups) != 1 || !reflect.DeepEqual(out.Groups[0].Values, []any{int64(2), "1.23", int64(1), "2.46", int64(1)}) {
		t.Fatal("shared virtual inputs must retain their own read scope", out, err)
	}
	d.Kind = "chart"
	d.GroupBy = []string{"due"}
	out, err = r.Analytics(ctx, actor, d)
	if err != nil || len(out.Groups) != 1 || out.Groups[0].Values[0] != int64(1) {
		t.Fatal(out, err)
	}
	d.GroupBy = []string{"secret"}
	if _, err := r.Analytics(ctx, actor, d); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("denied group", err)
	}
	board := presentation.Board{Object: "Deal", Query: records.Query{Fields: []string{}}, GroupBy: "phase", Columns: []presentation.Column{{Value: "new"}, {Value: nil}}}
	page, err := r.Kanban(ctx, actor, board)
	if err != nil || len(page.Columns) != 2 || *page.Columns[0].Total != 1 || *page.Columns[1].Total != 0 {
		t.Fatal(page, err)
	}
	cal := presentation.Calendar{From: "2026-10-01", To: "2026-11-01", TimeZone: "UTC", Sources: []presentation.Source{{Object: "Deal", StartField: "due"}}}
	events, err := r.Calendar(ctx, actor, cal)
	if err != nil || len(events.Items) != 1 {
		t.Fatal(events, err)
	}
	rights["due"], rights["price"], rights["phase"] = metadata.AccessNone, metadata.AccessNone, metadata.AccessNone
	publish()
	detail, err := r.Get(ctx, actor, "Deal", ownDeal)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := detail.Values["due"]; ok {
		t.Fatal("revoked presentation input")
	}
	if _, ok := detail.Values["price"]; ok {
		t.Fatal("revoked amount")
	}
	d.Kind, d.GroupBy = "metric", nil
	if _, err = r.Analytics(ctx, actor, d); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("measure after revocation", err)
	}
	if _, err = r.Calendar(ctx, actor, cal); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("calendar after revocation", err)
	}
	if _, err = r.Kanban(ctx, actor, board); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("board after revocation", err)
	}
	grant.Scope = "own"
	publish()
	d.Measures = d.Measures[:1]
	out, err = r.Analytics(ctx, actor, d)
	if err != nil || len(out.Groups) != 1 || out.Groups[0].Values[0] != int64(1) {
		t.Fatal("count after revocation", out, err)
	}
}

func TestPresentationScopeFollowsReadableVirtualInputs(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Company.json": {Data: []byte(`{"fields":{
			"limit":{"type":"integer"},"purchases":{"type":"relation_many"},
			"activeCount":{"type":"rollup","settings":{"calculation":{"path":"purchases","aggregate":"count",
				"filter":{"field":"product.active","op":"eq","value":true}}}}
		},"relations":{"purchases":{"targets":["Purchase"],"inverseOf":"customer"}}}`)},
		"definition/objects/Product.json": {Data: []byte(`{"fields":{"active":{"type":"boolean"}}}`)},
		"definition/objects/Purchase.json": {Data: []byte(`{"fields":{
			"day":{"type":"date"},"customer":{"type":"relation"},"product":{"type":"relation"},"phase":{"type":"enum","settings":{"options":["new","done"]}},
			"customerLimit":{"type":"lookup","settings":{"calculation":{"path":"customer.limit","mode":"sync"}}},
			"doubled":{"type":"expression","settings":{"expressionTemplate":{"source":"{customerLimit} * 2"}}},
			"captured":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"customer.limit","mode":"copy_once"}}}
		},"relations":{"customer":{"targets":["Company"]},"product":{"targets":["Product"]}}}`)},
	})
	customer := fCreate(t, repo, admin, "Company", map[string]any{"name": "Supplier", "limit": 2})
	product := fCreate(t, repo, admin, "Product", map[string]any{"name": "Item", "active": false})
	purchase := fCreate(t, repo, admin, "Purchase", map[string]any{"name": "Order", "day": "2026-03-01", "customerId": customer.ID, "productId": product.ID, "phase": "new"})
	// Creating the purchase also changes the customer's inverse relation.
	customer, err := repo.Get(ctx, admin, "Company", customer.ID)
	if err != nil {
		t.Fatal(err)
	}
	reader, role := costActor(t, repo, admin)
	grant := records.RoleGrant{RoleID: role, Action: "read", Scope: "all"}
	publish := func(object string, g records.RoleGrant) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, object, records.ObjectACL{Grants: []records.RoleGrant{g}}); err != nil {
			t.Fatal(err)
		}
	}
	publish("Company", grant)
	publish("Purchase", grant)
	publish("Product", grant)
	metric := presentation.Dataset{Kind: "metric", Object: "Purchase", Measures: []presentation.Measure{{Op: "sum", Field: "customerLimit"}}}
	read := func(d presentation.Dataset, want ...string) presentation.DatasetPage {
		t.Helper()
		page, err := repo.Analytics(ctx, reader, d)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(page.Scope.Objects, want) {
			t.Errorf("%s scope %v, want %v", d.Kind, page.Scope.Objects, want)
		}
		return page
	}
	before := read(metric, "Company", "Purchase")
	if _, err := repo.Update(ctx, admin, "Company", customer.ID, records.Change{Version: customer.Version, Values: map[string]any{"limit": 3}}); err != nil {
		t.Fatal(err)
	}
	after := read(metric, "Company", "Purchase")
	if before.Groups[0].Values[0] != "2" || after.Groups[0].Values[0] != "3" || after.Scope.ACL != before.Scope.ACL {
		t.Fatal("lookup totals", before, after)
	}
	var events []records.RecordChange
	for _, obj := range before.Scope.Objects {
		page, err := repo.Changes(ctx, reader, records.Ref{Object: obj}, before.Scope.Cursor, 10)
		if err != nil {
			t.Fatal(err)
		}
		events = append(events, page.Items...)
	}
	if len(events) != 1 || events[0].ID != customer.ID || events[0].Object != "Company" {
		t.Errorf("expected a single source event from the returned scope, got %v", events)
	}
	rows := presentation.Dataset{Kind: "records", Object: "Purchase", Query: records.Query{Fields: []string{"doubled"}}}
	got := read(rows, "Company", "Purchase").Records.Items[0]
	if got.Version != purchase.Version || got.Values["doubled"] != "6" {
		t.Fatal(got)
	}
	rows.Query.Fields = []string{"captured"}
	read(rows, "Purchase")
	rows.Query.FilterText = "customerLimit > 2"
	read(rows, "Company", "Purchase")
	rows.Query.FilterText = ""
	rows.Query.Sort = []records.QuerySort{{Field: "doubled"}}
	read(rows, "Company", "Purchase")

	board, err := repo.Kanban(ctx, reader, presentation.Board{
		Object: "Purchase", GroupBy: "phase", Columns: []presentation.Column{{Value: "new"}},
		Query: records.Query{Fields: []string{"name"}, FilterText: "customerLimit > 2"},
	})
	if err != nil || len(board.Columns[0].Items) != 1 || !slices.Equal(board.Scope.Objects, []string{"Company", "Purchase"}) {
		t.Fatal("board filter input", board, err)
	}
	calendar, err := repo.Calendar(ctx, reader, presentation.Calendar{
		From: "2026-03-01", To: "2026-03-02", TimeZone: "UTC",
		Sources: []presentation.Source{{Object: "Purchase", StartField: "day", Query: records.Query{Fields: []string{"doubled"}}}},
	})
	if err != nil || len(calendar.Items) != 1 || !slices.Equal(calendar.Scope.Objects, []string{"Company", "Purchase"}) {
		t.Fatal("calendar projection input", calendar, err)
	}

	// A display path alone brings its target into scope. The traversal
	// field must stay out of the selected record's local values.
	rows.Query = records.Query{Fields: []string{}, RelatedFields: []string{"customer.name", "customer.limit"}}
	got = read(rows, "Company", "Purchase").Records.Items[0]
	if len(got.Values) != 0 || got.RelatedValues["customer.name"] != "Supplier" || got.RelatedValues["customer.limit"] == nil {
		t.Fatal("records widget projection", got)
	}
	board, err = repo.Kanban(ctx, reader, presentation.Board{
		Object: "Purchase", GroupBy: "phase", Columns: []presentation.Column{{Value: "new"}}, Query: rows.Query,
	})
	if err != nil || !slices.Equal(board.Scope.Objects, []string{"Company", "Purchase"}) ||
		len(board.Columns[0].Items) != 1 || board.Columns[0].Items[0].RelatedValues["customer.name"] != "Supplier" {
		t.Fatal("board projection", board, err)
	}

	// Product is only referenced by the member predicate.
	count := presentation.Dataset{Kind: "metric", Object: "Company", Measures: []presentation.Measure{{Op: "sum", Field: "activeCount"}}}
	if got := read(count, "Company", "Product", "Purchase").Groups[0].Values[0]; got != "0" {
		t.Fatal("inactive product counted", got)
	}
	if _, err := repo.Update(ctx, admin, "Product", product.ID, records.Change{Version: product.Version, Values: map[string]any{"active": true}}); err != nil {
		t.Fatal(err)
	}
	if got := read(count, "Company", "Product", "Purchase").Groups[0].Values[0]; got != "1" {
		t.Fatal("active product not counted", got)
	}

	// A readable result does not entitle the reader to discover its inputs.
	grant.FieldAccess = map[string]metadata.AccessLevel{"active": metadata.AccessNone}
	publish("Product", grant)
	if got := read(count, "Company").Groups[0].Values[0]; got != "1" {
		t.Fatal("private predicate changed independent result access", got)
	}
	grant.FieldAccess = map[string]metadata.AccessLevel{"limit": metadata.AccessNone}
	publish("Company", grant)
	if related := read(rows, "Company", "Purchase").Records.Items[0].RelatedValues; len(related) != 1 || related["customer.name"] != "Supplier" {
		t.Fatal("restricted display field", related)
	}
	if masked := read(metric, "Purchase"); masked.Groups[0].Values[0] != "3" {
		t.Fatal("private source changed independent result access", masked)
	}
}
