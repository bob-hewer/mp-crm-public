package postgres

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/resources"
)

func seedOrderPages(t *testing.T, f *orderFixture) {
	t.Helper()
	run := func(sql string, args ...any) {
		if _, err := f.pool.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	for _, object := range []string{"Client", "Order"} {
		id := func(prefix int) string {
			return fmt.Sprintf("('%08d-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid", prefix)
		}
		fields := []string{"id", attr("createdAt"), attr("updatedAt"), attr("updatedById"), attr("createdById"), attr("name")}
		values := []string{"id", "now()", "now()", "$1"}
		prefix, deleted := 2, "n%19=0"
		if object == "Order" {
			prefix, deleted = 1, "n%13=0 OR n%17=0"
			fields = append(fields, attr("clientId"), attr("amount"))
			values = append(values, "CASE WHEN n%3=1 THEN $2::uuid ELSE $1::uuid END", "CASE WHEN n%7=0 THEN 'Draft' ELSE 'Mix '||n%5 END", "CASE WHEN n%29<>0 THEN "+id(2)+" END", "n")
		} else {
			fields = append(fields, attr("rank"))
			values = append(values, "CASE WHEN n%4<2 THEN $2::uuid ELSE $1::uuid END", "CASE WHEN n%11=0 THEN 'Customer' ELSE 'STUDIO' END", "n%6")
		}
		fields = append(fields, schema.TrashColumn)
		values = append(values, "CASE WHEN "+deleted+" THEN true END")
		run(fmt.Sprintf(`WITH data AS MATERIALIZED (SELECT %s id,n FROM generate_series(1,22500)n),
      ids AS (INSERT INTO %s(id,object_key) SELECT id,'%s' FROM data RETURNING id),
      versions AS (INSERT INTO %s(id,version,deleted_at) SELECT id,1,CASE WHEN %s THEN now() END FROM data JOIN ids USING(id))
      INSERT INTO %s(%s) SELECT %s FROM data`, id(prefix), accountIdentities, object, lifecycle, deleted, objectTable(object), strings.Join(fields, ","), strings.Join(values, ",")), f.admin.SubjectID, f.actor.SubjectID)
	}
	edges := edgeTable("Order", "teams")
	run("INSERT INTO "+edges+"(id,source_id,target_id) SELECT gen_random_uuid(),id,CASE WHEN "+attr("amount")+"%5<2 THEN $1::uuid ELSE $2::uuid END FROM "+objectTable("Order"), f.first, f.other)
	run("INSERT INTO "+edges+"(id,source_id,target_id) SELECT gen_random_uuid(),id,$1 FROM "+objectTable("Order")+" WHERE "+attr("amount")+"%4=0", f.second)
	for _, table := range []string{accountIdentities, lifecycle, objectTable("Order"), objectTable("Client"), edges} {
		run("ANALYZE " + table)
	}
}

// Each first execution gets a fresh backend session. The isolated cluster
// may already have the synthetic data in its shared buffers.
func samplePlan(t *testing.T, f *orderFixture, stmt pgx.TraceQueryStartData) string {
	t.Helper()
	conn, err := pgx.ConnectConfig(t.Context(), f.pool.Config().ConnConfig.Copy())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(t.Context())
	var samples []float64
	var shape string
	var planning float64
	for i := 0; i < 6; i++ {
		var raw []byte
		if err := conn.QueryRow(t.Context(), "EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) "+stmt.SQL, stmt.Args...).Scan(&raw); err != nil {
			t.Fatal(err)
		}
		var result []struct {
			Plan     map[string]any
			Planning float64 `json:"Planning Time"`
			Time     float64 `json:"Execution Time"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		p := result[0]
		var nodes []string
		var visit func(map[string]any)
		visit = func(node map[string]any) {
			nodes = append(nodes, fmt.Sprint(node["Node Type"]))
			children, _ := node["Plans"].([]any)
			for _, child := range children {
				visit(child.(map[string]any))
			}
		}
		visit(p.Plan)
		current := strings.Join(nodes, "/")
		if i == 0 {
			shape = current
			planning = p.Planning
		} else if current != shape {
			t.Log("plan changed:", current)
		}
		samples = append(samples, p.Time)
	}
	slices.Sort(samples[1:])
	return fmt.Sprintf("plan=%.3f first=%.3f warm=%.3f %s", planning, samples[0], samples[3], shape)
}

// Build the expected result without the query compiler. Within each
// ascending title bucket, amounts descend. The group level includes owners.
func expectedOrders(mode string) []int {
	var expected []int
	for bucket := 0; bucket < 5; bucket++ {
		for n := 22500; n >= 50; n-- {
			if n%5 != bucket || n%7 == 0 || n%13 == 0 || n%17 == 0 || n%29 == 0 || n%19 == 0 || n%11 == 0 || n%6 < 2 {
				continue
			}
			if (mode == "own" || mode == "fields") && (n%3 != 1 || n%4 >= 2) || mode == "group" && n%3 != 1 && n%5 >= 2 && n%4 != 0 {
				continue
			}
			expected = append(expected, n)
		}
	}
	return expected
}

func TestWideOrderQuery(t *testing.T) {
	if os.Getenv("MPCRM_TEST_WIDE_QUERIES") != "1" {
		t.Skip("set MPCRM_TEST_WIDE_QUERIES=1 to measure order pages")
	}
	ctx := t.Context()
	f := orderQueryFixture(t)
	seedOrderPages(t, f)
	own := map[string]metadata.AccessLevel{"amount": metadata.AccessOwn}
	for _, mode := range []string{"all", "own", "group", "fields"} {
		scope, client := mode, mode
		var amount, rank map[string]metadata.AccessLevel
		if mode == "group" {
			client = "all"
		}
		if mode == "fields" {
			scope, client = "all", "all"
			amount = own
			rank = map[string]metadata.AccessLevel{"rank": metadata.AccessOwn}
		}
		f.policy(t, "Order", scope, amount)
		f.policy(t, "Client", client, rank)
		expected := expectedOrders(mode)
		q := orderQuery()
		q.Limit = 50
		for _, kind := range []string{"list", "cursor", "id"} {
			if kind == "id" {
				q = records.Query{ID: "00000001-0000-4000-8000-000000000100", Fields: q.Fields, Limit: 1}
			}
			f.trace.queries = nil
			start := time.Now()
			page, err := f.Query(ctx, f.actor, "Order", q)
			elapsed := time.Since(start)
			if err != nil {
				t.Fatal(err)
			}
			want := expected[:50]
			if kind == "cursor" {
				want = expected[50:100]
			}
			if kind == "id" {
				want = []int{100}
			} else if page.Total == nil || *page.Total != int64(len(expected)) || page.NextCursor == "" {
				t.Fatalf("%s unexpected total or missing cursor, expected %d rows", mode, len(expected))
			}
			if len(want) != len(page.Items) {
				t.Fatalf("%s %s length %d", mode, kind, len(page.Items))
			}
			for j, row := range page.Items {
				n := want[j]
				if row.ID != fmt.Sprintf("00000001-0000-4000-8000-%012d", n) || row.Values["name"] != fmt.Sprint("Mix ", n%5) || fmt.Sprint(row.Values["amount"]) != fmt.Sprint(n) {
					t.Fatalf("%s %s item %d: got %v want %d", mode, kind, j, row, n)
				}
			}
			q.Cursor = page.NextCursor
			t.Log(mode, kind, "selected", len(page.Items), "list total", len(expected), "calls", len(f.trace.queries), "elapsed", elapsed)
			statements := 0
			for _, stmt := range f.trace.queries {
				if strings.HasPrefix(stmt.SQL, "SELECT o.id::text,COALESCE(l.version,1)") || kind == "list" && strings.HasPrefix(stmt.SQL, "SELECT count(*)") {
					if strings.HasPrefix(stmt.SQL, "SELECT o.id::text") {
						statements++
					}
					t.Log(mode, kind, stmt.SQL[:14], samplePlan(t, f, stmt))
				}
			}
			if statements != 1 {
				t.Fatalf("%s %s: %d page statements", mode, kind, statements)
			}
		}
		err := f.run(ctx, f.actor, func(tx *recordTx) error {
			start := time.Now()
			m, err := loadActorMembership(ctx, tx.Tx, f.actor)
			if err != nil {
				return err
			}
			assigned := time.Since(start)
			if len(m.Groups) != 2 {
				t.Fatalf("expected both groups, got %d", len(m.Groups))
			}
			tx.membership = m
			start = time.Now()
			for i := 0; i < 1000; i++ {
				for _, key := range []string{"Client", "Order"} {
					d, ok := tx.cat.RecordPermissions(key, *m)
					if !ok {
						t.Fatal(key)
					}
					tx.decisions[key] = d
				}
			}
			rights := time.Since(start) / 1000
			start = time.Now()
			for i := 0; i < 200; i++ {
				q := orderQuery()
				q.Limit = 50
				p, err := tx.querySelection("Order", &q)
				if err != nil {
					return err
				}
				o, err := tx.queryOrder("Order", q, &p)
				if err != nil {
					return err
				}
				o.apply(&p, queryPosition{}, 51)
			}
			build := time.Since(start) / 200
			// Capture the full page build up to the first pgx call, including
			// the SELECT list. Membership and record decisions already exist.
			q := orderQuery()
			q.Limit = 50
			q.IncludeTotal = false
			f.trace.queries = nil
			start = time.Now()
			if _, err := tx.queryPage("Order", q); err != nil {
				return err
			}
			if len(f.trace.queries) == 0 || !strings.HasPrefix(f.trace.queries[0].SQL, "SELECT o.id::text") {
				t.Fatal("unexpected query before page")
			}
			t.Log(mode, "membership", assigned, "rights", rights, "selection/order/seek generation", build, "full generation", f.trace.pageStart.Sub(start))
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	measureOrderCatalog(t, f)
}

func measureOrderCatalog(t *testing.T, f *orderFixture) {
	t.Helper()
	ctx := t.Context()
	factory, err := metadata.CollectFactory(resources.Factory())
	if err != nil {
		t.Fatal(err)
	}
	custom := metadata.Documents{}
	for k, v := range f.files {
		doc, format, revision, err := metadata.DecodeSourceFile(k, v.Data)
		if err != nil {
			t.Fatal(err)
		}
		custom[k], err = metadata.CanonicalDocument(doc, format, max(int(revision), 1))
		if err != nil {
			t.Fatal(err)
		}
	}
	if err = f.service.PublishCatalog(ctx, f.catalog.WithLayers(metadata.Layers{Factory: factory, Custom: custom}), false); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		start := time.Now()
		layers, err := f.service.CatalogLayers(ctx)
		if err != nil {
			t.Fatal(err)
		}
		roles, err := f.service.RoleKeys(ctx)
		if err != nil {
			t.Fatal(err)
		}
		load := time.Since(start)
		start = time.Now()
		c, err := metadata.LoadWithRoleKeys(layers.Factory, layers.Custom, roles)
		if err != nil {
			t.Fatal(err)
		}
		_ = newRecordModel(c)
		t.Log("catalog and role keys", load, "compile", time.Since(start))
	}
}
