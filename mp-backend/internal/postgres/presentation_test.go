package postgres

import (
	"encoding/json"
	"errors"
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
		detail, err := r.Query(ctx, p, "Deal", g.Drilldown)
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
}

func TestPresentationPermissions(t *testing.T) {
	ctx := t.Context()
	r, pool, p := aclRecordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{
        "fields":{"owner":{"type":"relation"},"price":{"type":"decimal"},"due":{"type":"date","settings":{"presentation":{"detail":false}}},"secret":{"type":"short_text"},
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
			"name": "Name", "ownerId": id, "price": []string{"1.23", "999.99"}[i], "due": "2026-10-10", "secret": "private",
		}})
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			ownDeal = deal.ID
		}
	}
	rights := map[string]metadata.AccessLevel{"price": metadata.AccessOwn, "doubled": metadata.AccessOwn, "secret": metadata.AccessNone, "due": metadata.AccessOwn}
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
	board := presentation.Board{Object: "Deal", Query: records.Query{Fields: []string{}}, GroupBy: "due", Columns: []presentation.Column{{Value: "2026-10-10"}, {Value: nil}}}
	page, err := r.Kanban(ctx, actor, board)
	if err != nil || len(page.Columns) != 2 || *page.Columns[0].Total != 1 || *page.Columns[1].Total != 0 {
		t.Fatal(page, err)
	}
	cal := presentation.Calendar{From: "2026-10-01", To: "2026-11-01", TimeZone: "UTC", Sources: []presentation.Source{{Object: "Deal", StartField: "due"}}}
	events, err := r.Calendar(ctx, actor, cal)
	if err != nil || len(events.Items) != 1 {
		t.Fatal(events, err)
	}
	rights["due"], rights["price"] = metadata.AccessNone, metadata.AccessNone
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
		"definition/objects/Company.json": {Data: []byte(`{"fields":{"limit":{"type":"integer"}}}`)},
		"definition/objects/Purchase.json": {Data: []byte(`{"fields":{
			"day":{"type":"date"},"customer":{"type":"relation"},
			"customerLimit":{"type":"lookup","settings":{"calculation":{"path":"customer.limit","mode":"sync"}}},
			"doubled":{"type":"expression","settings":{"expressionTemplate":{"source":"{customerLimit} * 2"}}},
			"captured":{"type":"lookup","settings":{"materialized":true,"calculation":{"path":"customer.limit","mode":"copy_once"}}}
		},"relations":{"customer":{"targets":["Company"]}}}`)},
	})
	customer := fCreate(t, repo, admin, "Company", map[string]any{"name": "Supplier", "limit": 2})
	purchase := fCreate(t, repo, admin, "Purchase", map[string]any{"name": "Order", "day": "2026-03-01", "customerId": customer.ID})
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
		Object: "Purchase", GroupBy: "customerLimit", Columns: []presentation.Column{{Value: int64(3)}},
		Query: records.Query{Fields: []string{"name"}},
	})
	if err != nil || len(board.Columns[0].Items) != 1 || !slices.Equal(board.Scope.Objects, []string{"Company", "Purchase"}) {
		t.Fatal("board group input", board, err)
	}
	calendar, err := repo.Calendar(ctx, reader, presentation.Calendar{
		From: "2026-03-01", To: "2026-03-02", TimeZone: "UTC",
		Sources: []presentation.Source{{Object: "Purchase", StartField: "day", Query: records.Query{Fields: []string{"doubled"}}}},
	})
	if err != nil || len(calendar.Items) != 1 || !slices.Equal(calendar.Scope.Objects, []string{"Company", "Purchase"}) {
		t.Fatal("calendar projection input", calendar, err)
	}

	// A readable result does not entitle the reader to discover its inputs.
	grant.FieldAccess = map[string]metadata.AccessLevel{"limit": metadata.AccessNone}
	publish("Company", grant)
	if masked := read(metric, "Purchase"); masked.Groups[0].Values[0] != "3" {
		t.Fatal("private source changed independent result access", masked)
	}
}
