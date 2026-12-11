package migrations

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
	fixture "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func upgradedCatalog(t *testing.T, payment string) *metadata.Catalog {
	t.Helper()
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Payment.json": {Data: []byte(payment)}})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

const upgradePayment = `{"fields":{"buyer":{"type":"relation","settings":{"required":true}},"seller":{"type":"relation","settings":{"unique":true}},"orders":{"type":"relation_many"}},"relations":{"buyer":{"targets":["User"]},"seller":{"targets":["User"]},"orders":{"targets":["Payment"]}}}`

// The fixture is the serialized physical model from cbbaedc for upgradePayment
// plus the factory catalog. Keeping it fixed exercises the released receipt shape.
func TestUpgradeUnchangedCBBAEDCPhysicalModel(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	catalog := upgradedCatalog(t, upgradePayment)
	// A projection upgrade reuses the accepted definition. Role.key is a
	// subsequent factory change, so its DDL belongs to a later publication.
	beforeKey := catalog.Definitions()
	delete(beforeKey.Objects["Role"].Fields, "key")
	delete(beforeKey.Protection["objects/Role"].Fields, "key")
	prior, err := metadata.Compile(beforeKey)
	if err != nil {
		t.Fatal(err)
	}
	next, err := schema.Project(prior)
	if err != nil {
		t.Fatal(err)
	}
	definition, err := json.Marshal(prior.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("testdata/cbbaedc_model.json")
	if err != nil {
		t.Fatal(err)
	}
	var old schema.Model
	if err = json.Unmarshal(raw, &old); err != nil {
		t.Fatal(err)
	}
	initial, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: old, Definition: definition})
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `CREATE INDEX acl_role_users_by_user ON mpcrm_data.rel_role__users(target_id,source_id);
 CREATE INDEX acl_group_users_by_user ON mpcrm_data.rel_group__users(source_id,target_id);
 INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES('00000000-0000-0000-0000-000000000001','User');
 INSERT INTO mpcrm_data.obj_user(id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT id,'example','user',now(),now(),id,id FROM mpcrm_data.record_identity`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: definition, Expected: initial}); err == nil {
		t.Fatal("adopted a wrongly defined legacy index")
	}
	if _, err = pool.Exec(ctx, `DROP INDEX mpcrm_data.acl_group_users_by_user; CREATE INDEX acl_group_users_by_user ON mpcrm_data.rel_group__users(target_id,source_id)`); err != nil {
		t.Fatal(err)
	}
	var roleOID, groupOID uint32
	if err = pool.QueryRow(ctx, `SELECT 'mpcrm_data.acl_role_users_by_user'::regclass::oid,'mpcrm_data.acl_group_users_by_user'::regclass::oid`).Scan(&roleOID, &groupOID); err != nil {
		t.Fatal("failed upgrade changed original indexes", err)
	}
	for i := 0; i < 2; i++ {
		got, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: definition, Expected: initial})
		if err != nil || got != initial {
			t.Fatalf("upgrade/replay digest %s, error %v", got, err)
		}
	}
	checkSQL(t, pool, `SELECT EXISTS(SELECT FROM mpcrm_data.obj_user WHERE a_name='example')`)
	checkSQL(t, pool, `SELECT count(*)=2 AND NOT bool_or(attnotnull) FROM pg_attribute WHERE attrelid='mpcrm_data.obj_payment'::regclass AND attname IN ('a_buyer_id','a_name')`)
	checkSQL(t, pool, `SELECT count(*)=5 AND bool_and(attnotnull) FROM pg_attribute WHERE attrelid='mpcrm_data.obj_payment'::regclass AND attname IN ('id','a_created_at','a_created_by_id','a_updated_at','a_updated_by_id')`)
	checkSQL(t, pool, `SELECT attnotnull FROM pg_attribute WHERE attrelid='mpcrm_data.obj_user'::regclass AND attname='a_user_type'`)
	for _, oid := range []uint32{roleOID, groupOID} {
		checkSQL(t, pool, `SELECT count(*)=1 AND bool_and(indexrelid=$1) FROM pg_index WHERE indrelid=(SELECT indrelid FROM pg_index WHERE indexrelid=$1) AND NOT indisunique`, oid)
	}
	checkSQL(t, pool, `SELECT count(*)=2 FROM pg_index WHERE indrelid='mpcrm_data.rel_payment__orders'::regclass AND NOT indisprimary`)

	checkSQL(t, pool, `SELECT NOT EXISTS(SELECT FROM pg_attribute WHERE attrelid='mpcrm_data.obj_role'::regclass AND attname='a_key' AND NOT attisdropped)`)
	if err := schema.Publish(ctx, catalog, initial, (Executor{Pool: pool}).Apply); err != nil {
		t.Fatal("publish role key", err)
	}
	if digest, err := CurrentPublication(ctx, pool); err != nil || digest != catalog.Digest() || digest == initial {
		t.Fatalf("unexpected publication after adding role key: %s, error %v", digest, err)
	}
	checkSQL(t, pool, `SELECT EXISTS(SELECT FROM pg_constraint c
 JOIN pg_attribute a ON a.attrelid=c.conrelid AND c.conkey=ARRAY[a.attnum]
 WHERE c.conrelid='mpcrm_data.obj_role'::regclass AND c.contype='u'
 AND a.attname='a_key' AND a.atttypid='pg_catalog.text'::regtype AND NOT a.attisdropped)`)
}

func checkSQL(t *testing.T, pool *pgxpool.Pool, query string, args ...any) {
	t.Helper()
	var ok bool
	if err := pool.QueryRow(t.Context(), query, args...).Scan(&ok); err != nil || !ok {
		t.Fatalf("%s: %v, %v", query, ok, err)
	}
}

func TestRequiredChangePreservesLegacyNullAndIndexCoverage(t *testing.T) {
	pool := fixture.Database(t)
	ctx := t.Context()
	publish := func(payment string) {
		t.Helper()
		c := upgradedCatalog(t, payment)
		model, err := schema.Project(c)
		if err != nil {
			t.Fatal(err)
		}
		def, err := json.Marshal(c.Definitions())
		if err != nil {
			t.Fatal(err)
		}
		if _, err = (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: model, Definition: def, CheckTransition: schema.CheckTransition}); err != nil {
			t.Fatal(err)
		}
	}
	// The original row is intentionally missing the buyer. Relaxing uniqueness
	// transfers reverse reads to a non-unique key without losing FK integrity.
	original := strings.Replace(upgradePayment, `"required":true`, `"required":false`, 1)
	publish(original)
	if _, err := pool.Exec(ctx, `INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES('00000000-0000-0000-0000-000000000001','User'),('00000000-0000-0000-0000-000000000002','Payment');
 INSERT INTO mpcrm_data.obj_user(id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT id,'example','user',now(),now(),id,id FROM mpcrm_data.record_identity WHERE object_key='User';
 INSERT INTO mpcrm_data.obj_payment(id,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT '00000000-0000-0000-0000-000000000002',now(),now(),id,id FROM mpcrm_data.obj_user`); err != nil {
		t.Fatal(err)
	}
	const sellerUnique = `SELECT count(*)=1 AND bool_and(indisunique=$1) FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0] WHERE i.indrelid='mpcrm_data.obj_payment'::regclass AND a.attname='a_seller_id'`
	checkSQL(t, pool, sellerUnique, true)
	publish(strings.Replace(upgradePayment, `"unique":true`, `"unique":false`, 1))
	checkSQL(t, pool, sellerUnique, false)
	checkSQL(t, pool, `SELECT count(*)=1 AND bool_and(a_buyer_id IS NULL) FROM mpcrm_data.obj_payment`)
	publish(upgradePayment)
	checkSQL(t, pool, sellerUnique, true)
}
