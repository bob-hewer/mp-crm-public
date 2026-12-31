package postgres

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type orderQueryTrace struct {
	queries   []pgx.TraceQueryStartData
	pageStart time.Time
}

func (tr *orderQueryTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if strings.HasPrefix(d.SQL, "SELECT o.id::text,COALESCE(l.version,1)") {
		tr.pageStart = time.Now()
	}
	tr.queries = append(tr.queries, d)
	return ctx
}
func (*orderQueryTrace) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

type orderFixture struct {
	*aclFixture
	pool                       *pgxpool.Pool
	admin, actor               iam.Principal
	role, first, second, other string
	trace                      *orderQueryTrace
}

func (f *orderFixture) create(t *testing.T, object string, values map[string]any) string {
	t.Helper()
	row, err := f.Create(t.Context(), f.admin, object, records.Change{Values: values})
	if err != nil {
		t.Fatal(err)
	}
	return row.ID
}

func (f *orderFixture) policy(t *testing.T, object, scope string, fields map[string]metadata.AccessLevel) {
	t.Helper()
	grant := records.RoleGrant{RoleID: f.role, Action: "read", Scope: scope, FieldAccess: fields}
	if err := f.publishACL(t.Context(), f.admin, object, records.ObjectACL{GroupField: "teams", Grants: []records.RoleGrant{grant}}); err != nil {
		t.Fatal(err)
	}
}

func orderRefs(ids ...string) []any {
	refs := []any{}
	for _, id := range ids {
		refs = append(refs, map[string]any{"id": id})
	}
	return refs
}

func orderQueryFixture(t *testing.T) *orderFixture {
	t.Helper()
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{
      "fields":{"teams":{"type":"relation_many"},"client":{"type":"relation"},"amount":{"type":"integer"},"contacts":{"type":"multi_contact"},
        "doubled":{"type":"expression","settings":{"expressionTemplate":{"source":"{amount} * 2"}}}},
      "relations":{"teams":{"targets":["Group"]},"client":{"targets":["Client"]}}
    }`)},
		"definition/objects/Client.json": {Data: []byte(`{
      "fields":{"teams":{"type":"relation_many"},"rank":{"type":"integer"}},
      "relations":{"teams":{"targets":["Group"]}}
    }`)},
	})
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Reader", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	f := &orderFixture{aclFixture: repo, pool: pool, admin: admin, actor: actor, trace: new(orderQueryTrace)}
	f.role = f.create(t, "Role", map[string]any{"name": "Team reader", "key": "team_reader"})
	team := func(name string) string {
		return f.create(t, "Group", map[string]any{"name": name, "roles": orderRefs(f.role), "users": orderRefs(actor.SubjectID)})
	}
	f.first, f.second = team("Sales"), team("Marketing")
	f.other = f.create(t, "Group", map[string]any{"name": "Support"})
	cfg := pool.Config()
	cfg.ConnConfig.Tracer = f.trace
	traced, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(traced.Close)
	repo.RecordRepository.pool = traced
	return f
}

func orderQuery() records.Query {
	return records.Query{Limit: 1, IncludeTotal: true, Fields: []string{"name", "amount"},
		Sort:       []records.QuerySort{{Field: "name"}, {Field: "amount", Desc: true}},
		FilterText: `name contains "mix" and amount >= 50 and client.rank >= 2 and client.name contains "studio"`}
}

func TestGroupSourceOncePerOrderAndClient(t *testing.T) {
	f := orderQueryFixture(t)
	f.policy(t, "Order", "group", nil)
	f.policy(t, "Client", "group", nil)
	both := orderRefs(f.first, f.second)
	client := f.create(t, "Client", map[string]any{"name": "STUDIO", "rank": 3, "teams": both})
	denied := f.create(t, "Client", map[string]any{"name": "STUDIO", "rank": 3, "teams": orderRefs(f.other)})
	order := func(amount int, customer string, teams []any) string {
		return f.create(t, "Order", map[string]any{"name": "Mix", "amount": amount, "teams": teams, "clientId": customer})
	}
	order(100, client, orderRefs(f.other))
	order(95, denied, both)
	first := order(90, client, both)
	second := order(80, client, orderRefs(f.second))
	f.trace.queries = nil
	q := orderQuery()
	for i, id := range []string{first, second} {
		page, err := f.Query(t.Context(), f.actor, "Order", q)
		if err != nil || page.Total == nil || *page.Total != 2 || len(page.Items) != 1 || page.Items[0].ID != id ||
			fmt.Sprint(page.Items[0].Values["amount"]) != []string{"90", "80"}[i] || (page.NextCursor == "") != (i == 1) {
			t.Fatalf("page %d: %+v, %v", i+1, page, err)
		}
		q.Cursor = page.NextCursor
	}
	var pages int
	for _, stmt := range f.trace.queries {
		if !strings.HasPrefix(stmt.SQL, "SELECT o.id::text,COALESCE(l.version,1)") {
			continue
		}
		pages++
		for _, object := range []string{"Order", "Client"} {
			if n := strings.Count(stmt.SQL, edgeTable(object, "teams")); n != 1 {
				t.Errorf("%s membership accessed %d times", object, n)
			}
		}
		if strings.Contains(stmt.SQL, f.first) || strings.Contains(stmt.SQL, f.second) {
			t.Error("group IDs leaked into SQL")
		}
	}
	if pages != 2 {
		t.Fatalf("expected one SELECT per page, got %d", pages)
	}
}

func (f *orderFixture) sqlProjection(t *testing.T) []any {
	t.Helper()
	ctx := t.Context()
	for _, stmt := range f.trace.queries {
		if !strings.HasPrefix(stmt.SQL, "SELECT o.id::text,COALESCE(l.version,1)") {
			continue
		}
		rows, err := f.pool.Query(ctx, stmt.SQL, stmt.Args...)
		if err != nil {
			t.Fatal(err)
		}
		values, err := pgx.CollectExactlyOneRow(rows, func(row pgx.CollectableRow) ([]any, error) { return row.Values() })
		if err != nil {
			t.Fatal(err)
		}
		return values[3:]
	}
	t.Fatal("missing page statement")
	return nil
}

// The authorized projection itself must omit the hidden scalar, even on a
// globally readable record. Exercise the actual statement sent by Query.
func TestOrderProjectionHidesGroupValuesInSQL(t *testing.T) {
	f := orderQueryFixture(t)
	ctx := t.Context()
	f.policy(t, "Order", "all", map[string]metadata.AccessLevel{"amount": metadata.AccessGroup, "doubled": metadata.AccessGroup})
	id := f.create(t, "Order", map[string]any{"name": "Hidden price", "amount": 123, "teams": orderRefs(f.other)})
	for _, field := range []string{"amount", "doubled"} {
		f.trace.queries = nil
		page, err := f.Query(ctx, f.actor, "Order", records.Query{ID: id, Fields: []string{field}, Limit: 1})
		if err != nil || len(page.Items) != 1 || len(page.Items[0].Values) != 0 {
			t.Fatal(page, err)
		}
		for _, value := range f.sqlProjection(t) {
			if value != nil {
				t.Errorf("PostgreSQL returned restricted %s: %v", field, value)
			}
		}
	}
}

func TestOrderExpressionsRespectIndependentGrants(t *testing.T) {
	f := orderQueryFixture(t)
	ctx := t.Context()
	f.policy(t, "Order", "all", map[string]metadata.AccessLevel{"amount": metadata.AccessGroup, "doubled": metadata.AccessGroup})
	f.policy(t, "Client", "all", map[string]metadata.AccessLevel{"rank": metadata.AccessGroup})
	order := func(amount any, team string) string {
		client := f.create(t, "Client", map[string]any{"name": "Client", "rank": amount, "teams": orderRefs(team)})
		return f.create(t, "Order", map[string]any{"name": "Mix", "amount": amount, "clientId": client, "teams": orderRefs(team)})
	}
	visible := order(70, f.first)
	hidden := order(99, f.other)
	order(nil, f.other)
	check := func(raw string, want int) {
		t.Helper()
		q := records.Query{Fields: []string{"name"}, IncludeTotal: true}
		if strings.HasPrefix(raw, "{") {
			q.Filter = []byte(raw)
		} else {
			q.FilterText = raw
		}
		page, err := f.Query(ctx, f.actor, "Order", q)
		if err != nil || page.Total == nil || *page.Total != int64(want) || len(page.Items) != want || want == 1 && page.Items[0].ID != visible {
			t.Errorf("%s: got %+v (%v), want %d", raw, page, err, want)
		}
	}
	for _, field := range []string{"amount", "doubled", "client.rank"} {
		check(field+" isNull", 0)
		check("not "+field+" isNull", 1)
		check("not "+field+" = 0", 1)
		check(fmt.Sprintf(`{"op":"not","args":[{"expr":"%s * 0","op":"eq","value":1}]}`, field), 1)
		check(fmt.Sprintf(`{"expr":"IS_NULL(%s)","op":"eq","value":true}`, field), 0)
		check(fmt.Sprintf(`{"expr":"%s + 1","op":"gt","value":1}`, field), 1)
	}
	page, err := f.Query(ctx, f.actor, "Order", records.Query{Limit: 1, Fields: []string{"doubled"}, Sort: []records.QuerySort{{Field: "doubled", Desc: true}}})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != visible || fmt.Sprint(page.Items[0].Values["doubled"]) != "140" {
		t.Fatal(page, err)
	}
	// A published result may be granted on its own while an ad hoc formula
	// must still respect the permissions of every operand it evaluates.
	f.policy(t, "Order", "all", map[string]metadata.AccessLevel{"amount": metadata.AccessGroup})
	check("doubled > 1", 2)
	check(`{"expr":"amount * 2","op":"gt","value":1}`, 1)
	row, err := f.Get(ctx, f.actor, "Order", hidden)
	if err != nil || row.Values["amount"] != nil || fmt.Sprint(row.Values["doubled"]) != "198" {
		t.Fatal(row, err)
	}
}

func TestOrderCollectionRolesMaskedBeforeProjection(t *testing.T) {
	f := orderQueryFixture(t)
	ctx := t.Context()
	grant := records.RoleGrant{RoleID: f.role, Action: "read", Scope: "all", AttributeAccess: map[string]metadata.AccessLevel{"contactsLabel": metadata.AccessGroup}}
	if err := f.publishACL(ctx, f.admin, "Order", records.ObjectACL{GroupField: "teams", Grants: []records.RoleGrant{grant}}); err != nil {
		t.Fatal(err)
	}
	for _, team := range []string{f.other, f.first} {
		id := f.create(t, "Order", map[string]any{"name": "Contacts", "contacts": []any{map[string]any{"kind": "email", "value": "sales@example.org", "label": "Private"}}, "teams": orderRefs(team)})
		f.trace.queries = nil
		page, err := f.Query(ctx, f.actor, "Order", records.Query{ID: id, Fields: []string{"contacts"}, Limit: 1})
		if err != nil || len(page.Items) != 1 || !strings.Contains(fmt.Sprint(page.Items[0].Values), "sales@example.org") {
			t.Fatal(page, err)
		}
		values := f.sqlProjection(t)
		if strings.Contains(fmt.Sprint(values), "Private") != (team == f.first) {
			t.Errorf("incorrect contact projection %v", values)
		}
	}
}
