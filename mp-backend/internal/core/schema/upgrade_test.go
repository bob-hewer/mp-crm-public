package schema

import (
	"encoding/json"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"strings"
	"testing"

	"mpcrm/internal/migrations"
	fixture "mpcrm/internal/testutil/metadata"
)

const upgradePayment = `{"fields":{"buyer":{"type":"relation","settings":{"required":true}},"seller":{"type":"relation","settings":{"unique":true}},"orders":{"type":"relation_many"}},"relations":{"buyer":{"targets":["User"]},"seller":{"targets":["User"]},"orders":{"targets":["Payment"]}}}`

// The fixture is the serialized physical model from cbbaedc for upgradePayment
// plus the factory catalog. Keeping it fixed exercises the released receipt shape.
func TestUpgradeUnchangedCBBAEDCPhysicalModel(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	catalog := loadCatalog(t, upgradePayment)
	next, err := Project(catalog)
	if err != nil {
		t.Fatal(err)
	}
	definition, err := json.Marshal(catalog.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("testdata/cbbaedc_model.json")
	if err != nil {
		t.Fatal(err)
	}
	var old migrations.Model
	if err = json.Unmarshal(raw, &old); err != nil {
		t.Fatal(err)
	}
	initial, err := migrations.Apply(ctx, pool, old, definition, nil, nil)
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
	if _, err = migrations.ApplyExpected(ctx, pool, next, definition, nil, nil, initial); err == nil {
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
		got, err := migrations.ApplyExpected(ctx, pool, next, definition, nil, nil, initial)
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
		c := loadCatalog(t, payment)
		model, err := Project(c)
		if err != nil {
			t.Fatal(err)
		}
		def, err := json.Marshal(c.Definitions())
		if err != nil {
			t.Fatal(err)
		}
		if _, err = migrations.Apply(ctx, pool, model, def, CheckTransition, nil); err != nil {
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
