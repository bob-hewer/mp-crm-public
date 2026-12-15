package postgres

import (
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

// Exercise the count branch of /query, including its identity and lifecycle
// joins. Only a single row has the requested status. A common value could
// legitimately be cheaper to find by a sequential scan.
func TestQueryLiteralEqualityUsesBTree(t *testing.T) {
	ctx := t.Context()
	const obj = "SampleTask"
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/SampleTask.json": {Data: []byte(`{
 "settings":{"indexes":{"fields":[{"field":"price","unique":true},{"field":"stage"},{"field":"qty"},{"field":"name"}]}},
 "fields":{"qty":{"type":"integer"},"price":{"type":"decimal"},"stage":{"type":"enum","settings":{"options":["open","done"]}}}
 }`)}})
	table := objectTable(obj)
	columns := []string{"id", attr("name"), attr("qty"), attr("price"), attr("stage"), attr("createdAt"), attr("updatedAt"), attr("createdById"), attr("updatedById")}
	stmt := `WITH data AS MATERIALIZED (SELECT gen_random_uuid() id,n FROM generate_series(1,10000) n),
 ids AS (INSERT INTO ` + accountIdentities + `(id,object_key) SELECT id,'SampleTask' FROM data RETURNING id),
 versions AS (INSERT INTO ` + lifecycle + `(id,version) SELECT id,1 FROM ids)
 INSERT INTO ` + table + "(" + strings.Join(columns, ",") + `)
 SELECT id,'Row '||n,n,n+0.25,CASE n WHEN 42 THEN 'open' ELSE 'done' END, now(),now(),$1,$1 FROM data`
	if _, err := pool.Exec(ctx, stmt, p.SubjectID); err != nil {
		t.Fatal(err)
	}
	cases := []struct{ filter, index string }{
		{`qty = 42`, schema.IndexName(schema.ObjectTable(obj), "lookup", schema.AttributeColumn("qty"))},
		{`name = "Row 42"`, schema.IndexName(schema.ObjectTable(obj), "lookup", schema.AttributeColumn("name"))},
		{`price = "42.25"`, schema.IndexName(schema.ObjectTable(obj), "unique", schema.AttributeColumn("price"))},
		{`stage = "open"`, schema.IndexName(schema.ObjectTable(obj), "lookup", schema.AttributeColumn("stage"))},
	}
	for _, target := range []string{table, accountIdentities, lifecycle} {
		if _, err := pool.Exec(ctx, "ANALYZE "+target); err != nil {
			t.Fatal(err)
		}
	}
	err := repo.run(ctx, p, func(tx *recordTx) error {
		if err := tx.allow(obj, "read"); err != nil {
			return err
		}
		for _, tc := range cases {
			q := records.Query{FilterText: tc.filter, CountOnly: true}
			page, err := tx.queryPage(obj, q)
			if err != nil {
				return err
			}
			if page.Total == nil || *page.Total != 1 {
				t.Errorf("%s: %+v", tc.filter, page)
			}
			plan := tx.baseSelection(obj)
			where, err := tx.queryFilter(obj, nil, tc.filter, &plan)
			if err != nil {
				return err
			}
			var detail string
			if err := tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON, COSTS OFF) SELECT count(*)"+plan.tables+plan.from+" AND ("+where+")", plan.args...).Scan(&detail); err != nil {
				return err
			}
			if !strings.Contains(detail, tc.index) {
				t.Errorf("no B-tree lookup for %s:\n%s", tc.filter, detail)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
