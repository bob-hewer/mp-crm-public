package migrations

import (
	"errors"
	"strings"
	"testing"

	"mpcrm/internal/core/schema"
	fixture "mpcrm/internal/testutil/metadata"
)

func TestPublishIndexesOnPopulatedObject(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	publisher := Executor{Pool: pool}
	const payment = `"fields":{"email":{"type":"email"},"code":{"type":"integer"}}`
	before := upgradedCatalog(t, `{"settings":{"indexes":{"fields":[]}},`+payment+`}`)
	next := upgradedCatalog(t, `{"settings":{"indexes":{"fields":[{"field":"name","dedup":true},{"field":"email","unique":true,"dedup":true}],"groups":[{"id":"nameCode","fields":["name","code"],"unique":true}]}},`+payment+`}`)
	if err := schema.Publish(ctx, before, "", publisher.Apply); err != nil {
		t.Fatal(err)
	}
	digest := before.Digest()
	execSQL(t, pool, `INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES('00000000-0000-0000-0000-000000000001','User'),('00000000-0000-0000-0000-000000000002','Payment');
 INSERT INTO mpcrm_data.obj_user(id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT id,'example','user',now(),now(),id,id FROM mpcrm_data.record_identity WHERE object_key='User';
 INSERT INTO mpcrm_data.obj_payment(id,a_name,a_code,a_email,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT '00000000-0000-0000-0000-000000000002','Anna',42,'a@example.test',now(),now(),id,id FROM mpcrm_data.obj_user`)
	for _, expected := range []string{digest, next.Digest()} {
		if err := schema.Publish(ctx, next, expected, publisher.Apply); err != nil {
			t.Fatal(err)
		}
	}
	checkSQL(t, pool, `SELECT count(*)=1 FROM mpcrm_data.obj_payment WHERE a_name='Anna' AND a_code=42 AND a_email='a@example.test'`)
	checkSQL(t, pool, `SELECT count(*)=2 FROM pg_index WHERE indrelid='mpcrm_data.obj_payment'::regclass AND indisunique AND NOT indisprimary`)
	checkSQL(t, pool, `SELECT count(*)=1 FROM pg_index WHERE indrelid='mpcrm_data.obj_payment'::regclass AND indexprs IS NOT NULL`)
}

func TestUpgradeAndVerifySearchIndexes(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	publisher := Executor{Pool: pool}
	const table = "obj_customer"
	old := schema.Model{Version: schema.ActiveUniqueVersion, Tables: map[string]map[string]string{table: {"a_name": "text", "a_status": "bigint", "in_trash": "boolean"}}}
	before := schema.Publication{Model: old, Definition: []byte(`"same"`)}
	digest, err := publisher.Apply(ctx, before)
	if err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `INSERT INTO mpcrm_data.obj_customer(id,a_name,a_status) SELECT gen_random_uuid(),CASE WHEN x<3 THEN '  АННА ' ELSE repeat(md5(x::text),120) END,x%5 FROM generate_series(1,1000)x`)
	model := old
	model.Version = schema.FieldIndexVersion
	model.Indexes = map[string][][]string{table: {{"a_status"}}}
	model.Folded = map[string][][]string{table: {{"a_name"}}}
	after := schema.Publication{Model: model, Definition: before.Definition, Expected: digest}
	for range 2 {
		if got, err := publisher.Apply(ctx, after); err != nil || got != digest {
			t.Fatal(got, err)
		}
	}
	name := schema.IndexName(table, "folded", "a_name")
	query := "SELECT id FROM mpcrm_data.obj_customer WHERE " + FoldedText("a_name") + "='анна'"
	checkSQL(t, pool, "SELECT count(*)=2 FROM ("+query+") a")
	var plan string
	if err := pool.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+query).Scan(&plan); err != nil || !strings.Contains(plan, name) {
		t.Fatalf("missing normalized search index: %v %s", err, plan)
	}
	drop := after
	drop.Definition = []byte(`"changed"`)
	drop.Model.Folded = nil
	drop.Model.Indexes = nil
	drop.CheckTransition = func([]byte, []byte) error { return nil }
	updated, err := publisher.Apply(ctx, drop)
	if err != nil {
		t.Fatal(err)
	}
	checkSQL(t, pool, `SELECT count(*)=0 FROM pg_index WHERE indrelid='mpcrm_data.obj_customer'::regclass AND NOT indisprimary`)
	after.Expected = updated
	after.CheckTransition = drop.CheckTransition
	if _, err := publisher.Apply(ctx, after); err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, "DROP INDEX "+qualified(name)+"; CREATE INDEX "+quoted(name)+" ON mpcrm_data.obj_customer USING hash (lower(a_name))")
	if _, err := CurrentPublication(ctx, pool); err == nil || errors.Is(err, ErrMissingPublication) {
		t.Fatal("altered expression accepted", err)
	}
}
