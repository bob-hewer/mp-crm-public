package migrations

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgconn"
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

const upgradePayment = `{"settings":{"indexes":{"fields":[{"field":"seller","unique":true}]}},"fields":{"buyer":{"type":"relation","settings":{"required":true}},"seller":{"type":"relation"},"orders":{"type":"relation_many"}},"relations":{"buyer":{"targets":["User"]},"seller":{"targets":["User"]},"orders":{"targets":["Payment"]}}}`

// The fixture is the serialized physical model from cbbaedc for upgradePayment
// plus the factory catalog. Keeping it fixed exercises the released receipt shape.
func TestUpgradeUnchangedCBBAEDCPhysicalModel(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	catalog := upgradedCatalog(t, upgradePayment)
	// The cbbaedc factory contained just the three IAM objects. Keep the
	// fixture's Payment extension. Later factory objects and Role.key must
	// be introduced by a separate publication with a new definition digest.
	historical := catalog.Definitions()
	for key := range historical.Objects {
		switch key {
		case "User", "Role", "Group", "Payment":
			continue
		}
		delete(historical.Objects, key)
		delete(historical.Protection, "objects/"+key)
	}
	delete(historical.Objects["Role"].Fields, "key")
	delete(historical.Objects["Role"].Settings, "indexes")
	delete(historical.Protection["objects/Role"].Fields, "key")
	prior, err := metadata.Compile(historical)
	if err != nil {
		t.Fatal(err)
	}
	next, err := schema.Project(prior)
	if err != nil {
		t.Fatal(err)
	}
	// The modern compiler installs system tags on every object. The old
	// digest and its projection must agree before the subsequent publication.
	historical = prior.Definitions()
	for object, spec := range historical.Objects {
		field := prior.TagField(object)
		delete(spec.Fields, field)
		delete(historical.Protection["objects/"+object].Fields, field)
		delete(next.Tables[schema.ObjectTable(object)], schema.AttributeColumn(field))
	}
	definition, err := json.Marshal(historical)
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
	if _, err := Verify(ctx, pool, schema.Publication{Model: next, Definition: definition, Expected: initial}, nil); !errors.Is(err, ErrMigrationRequired) {
		t.Fatal("expected a pending projection upgrade", err)
	}
	// New business tables cannot be smuggled into a projection-only upgrade.
	current, err := schema.Project(catalog)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: current, Definition: definition, Expected: initial}); err == nil || !strings.Contains(err.Error(), "incompatible physical bindings") {
		t.Fatalf("new factory schema with unchanged definition returned %v", err)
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

func TestUpgradeTaskReminders(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	executor := Executor{Pool: pool}
	catalog := upgradedCatalog(t, `{}`)
	prior := catalog.Definitions()
	delete(prior.Objects["Task"].Fields, "reminderOffsets")
	delete(prior.Protection["objects/Task"].Fields, "reminderOffsets")
	old, err := metadata.Compile(prior)
	if err != nil {
		t.Fatal(err)
	}
	if err := schema.Publish(ctx, old, "", executor.Apply); err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES(gen_random_uuid(),'User'),(gen_random_uuid(),'Task');
 INSERT INTO mpcrm_data.obj_user(id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT id,'example','user',now(),now(),id,id FROM mpcrm_data.record_identity WHERE object_key='User';
 INSERT INTO mpcrm_data.obj_task(id,a_start,a_reminder_minutes,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT i.id,'2099-01-01T10:00:00Z',15,now(),now(),u.id,u.id FROM mpcrm_data.record_identity i,mpcrm_data.obj_user u WHERE i.object_key='Task'`)
	if err := schema.Publish(ctx, catalog, old.Digest(), executor.Apply); err != nil {
		t.Fatal(err)
	}
	checkSQL(t, pool, `SELECT a_start='2099-01-01T10:00:00Z' AND a_reminder_minutes=15 AND a_reminder_offsets IS NULL FROM mpcrm_data.obj_task`)
}

func TestUpgradeTaskDescription(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	executor := Executor{Pool: pool}
	catalog := upgradedCatalog(t, `{}`)
	prior := catalog.Definitions()
	if prior.Objects["Task"].Fields["description"].Type != "rich_text" {
		t.Fatal("expected a document in the factory catalog")
	}
	prior.Objects["Task"].Fields["description"] = metadata.Field{Type: "long_text"}
	old, err := metadata.Compile(prior)
	if err != nil {
		t.Fatal(err)
	}
	if err := schema.Publish(ctx, old, "", executor.Apply); err != nil {
		t.Fatal(err)
	}
	// Exercise more than a batch, including a tombstone, NULL and empty text.
	execSQL(t, pool, `INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES(gen_random_uuid(),'User');
 INSERT INTO mpcrm_data.obj_user(id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT id,'example','user',now(),now(),id,id FROM mpcrm_data.record_identity WHERE object_key='User';
 INSERT INTO mpcrm_data.record_identity(id,object_key) SELECT gen_random_uuid(),'Task' FROM generate_series(1,36);
 INSERT INTO mpcrm_data.obj_task(id,a_description,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT i.id,E'**literal**\r\n\nПример',now(),now(),u.id,u.id FROM mpcrm_data.record_identity i,mpcrm_data.obj_user u WHERE i.object_key='Task';
 UPDATE mpcrm_data.obj_task SET a_description=NULL WHERE id IN (SELECT id FROM mpcrm_data.obj_task ORDER BY id LIMIT 1);
 UPDATE mpcrm_data.obj_task SET a_description='', in_trash=true WHERE id IN (SELECT id FROM mpcrm_data.obj_task ORDER BY id OFFSET 1 LIMIT 1);
 UPDATE mpcrm_data.obj_task SET a_description=repeat(E'\n',10000) WHERE id IN (SELECT id FROM mpcrm_data.obj_task ORDER BY id DESC LIMIT 1)`)
	verify := func(ctx context.Context, p schema.Publication) (string, error) {
		return Verify(ctx, pool, p, nil)
	}
	if err := schema.Publish(ctx, catalog, old.Digest(), verify); !errors.Is(err, ErrMigrationRequired) {
		t.Fatal("expected a supported upgrade", err)
	}
	if err := schema.Publish(ctx, catalog, old.Digest(), executor.Apply); !errors.Is(err, ErrInvalidModel) {
		t.Fatal("a document beyond the node limit must stop publication", err)
	}
	checkSQL(t, pool, `SELECT count(*)=33 FROM mpcrm_data.obj_task WHERE a_description=E'**literal**\r\n\nПример'`)
	execSQL(t, pool, `UPDATE mpcrm_data.obj_task SET a_description='short' WHERE length(a_description)=10000`)
	if err := schema.Publish(ctx, catalog, old.Digest(), executor.Apply); err != nil {
		t.Fatal(err)
	}
	if err := schema.Publish(ctx, catalog, catalog.Digest(), verify); err != nil {
		t.Fatal(err)
	}
	if err := schema.Publish(ctx, catalog, catalog.Digest(), executor.Apply); err != nil {
		t.Fatal(err)
	}
	checkSQL(t, pool, `SELECT count(*)=36 AND count(a_description)=35 AND
 count(*) FILTER (WHERE a_description->>'schemaVersion'='1' AND a_description#>>'{doc,content,0,content,0,text}'='**literal**'
 AND a_description#>>'{doc,content,2,content,0,text}'='Пример')=33 AND
 count(*) FILTER (WHERE in_trash AND a_description#>'{doc,content}'='[{"type":"paragraph"}]'::jsonb)=1 FROM mpcrm_data.obj_task`)
}

func TestUpgradeManagedTags(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	executor := Executor{Pool: pool}
	catalog := upgradedCatalog(t, `{}`)
	prior := catalog.Definitions()
	model, err := schema.Project(catalog)
	if err != nil {
		t.Fatal(err)
	}
	// Reconstruct both released shapes. Task has only its relation, while
	// Payment received the interim multi_enum alongside the CRM relation.
	for object, target := range map[string]string{"Task": "TaskTag", "Payment": "Tag"} {
		owner, edge, table := schema.ObjectTable(object), schema.RelationTable(object, "tags"), schema.ObjectTable(target)
		o := prior.Objects[object]
		member := metadata.Field{Type: "relation_many"}
		name := metadata.Field{Type: "short_text", Settings: map[string]json.RawMessage{"required": []byte("true")}}
		settings := map[string]json.RawMessage{"titleField": []byte(`"name"`)}
		if object == "Payment" {
			settings["showNavigation"] = []byte("false")
			member.Settings = map[string]json.RawMessage{"presentation": []byte(`{"compact":false,"copyable":false,"create":false,"detail":false,"layoutEditor":false,"list":false}`)}
			o.Fields["crmTags"] = o.Fields["tags"]
			model.Tables[owner]["a_crm_tags"] = "jsonb"
		}
		delete(model.Tables[owner], "a_tags")
		o.Fields["tags"] = member
		o.Relations["tags"] = metadata.Relation{Targets: []string{target}}
		prior.Objects[target] = metadata.Object{
			Settings: settings, Fields: map[string]metadata.Field{"name": name},
			Relations: map[string]metadata.Relation{},
		}
		model.Tables[table] = map[string]string{"a_name": "text", "in_trash": "boolean"}
		model.Tables[edge] = map[string]string{"source_id": "uuid", "target_id": "uuid"}
		model.References[edge] = map[string]string{"source_id": owner, "target_id": table}
	}
	definition, err := json.Marshal(prior)
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := executor.Apply(ctx, schema.Publication{Definition: definition, Model: model})
	if err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES(gen_random_uuid(),'User'),(gen_random_uuid(),'Payment');
 INSERT INTO mpcrm_data.obj_user(id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT id,'example','user',now(),now(),id,id FROM mpcrm_data.record_identity WHERE object_key='User';
 INSERT INTO mpcrm_data.obj_payment(id,a_crm_tags,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT i.id,'["kept"]',now(),now(),u.id,u.id FROM mpcrm_data.record_identity i,mpcrm_data.obj_user u WHERE i.object_key='Payment';
 INSERT INTO mpcrm_data.obj_tag(id,a_name) VALUES(gen_random_uuid(),'occupied');
 INSERT INTO mpcrm_data.rel_payment__tags(id,source_id,target_id)
 SELECT gen_random_uuid(),p.id,t.id FROM mpcrm_data.obj_payment p,mpcrm_data.obj_tag t`)
	verify := func(ctx context.Context, p schema.Publication) (string, error) {
		return Verify(ctx, pool, p, nil)
	}
	if err := schema.Publish(ctx, catalog, accepted, verify); !errors.Is(err, ErrMigrationRequired) {
		t.Fatal("expected supported migration", err)
	}
	if err := schema.Publish(ctx, catalog, accepted, executor.Apply); !errors.Is(err, ErrInvalidModel) {
		t.Fatal("accepted occupied tag membership", err)
	}
	checkSQL(t, pool, `SELECT EXISTS (SELECT FROM mpcrm_data.rel_payment__tags)`)
	execSQL(t, pool, `DELETE FROM mpcrm_data.rel_payment__tags`)
	if err := schema.Publish(ctx, catalog, accepted, executor.Apply); !errors.Is(err, ErrInvalidModel) {
		t.Fatal("accepted occupied tag storage", err)
	}
	checkSQL(t, pool, `SELECT to_regclass('mpcrm_data.rel_payment__tags') IS NOT NULL AND EXISTS (SELECT FROM mpcrm_data.obj_tag)`)
	execSQL(t, pool, `DELETE FROM mpcrm_data.obj_tag`)
	if err := schema.Publish(ctx, catalog, accepted, executor.Apply); err != nil {
		t.Fatal(err)
	}
	if err := schema.Publish(ctx, catalog, "", verify); err != nil {
		t.Fatal(err)
	}
	checkSQL(t, pool, `SELECT a_tags='["kept"]'::jsonb FROM mpcrm_data.obj_payment`)
	checkSQL(t, pool, `SELECT to_regclass('mpcrm_data.obj_task_tag') IS NULL AND to_regclass('mpcrm_data.obj_tag') IS NULL`)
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
	// The original row lacks a buyer. The complete FK lookup must remain
	// usable across changes to the separate active-row unique index.
	original := strings.Replace(upgradePayment, `"required":true`, `"required":false`, 1)
	publish(original)
	if _, err := pool.Exec(ctx, `INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES('00000000-0000-0000-0000-000000000001','User'),('00000000-0000-0000-0000-000000000002','Payment');
 INSERT INTO mpcrm_data.obj_user(id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT id,'example','user',now(),now(),id,id FROM mpcrm_data.record_identity WHERE object_key='User';
 INSERT INTO mpcrm_data.obj_payment(id,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT '00000000-0000-0000-0000-000000000002',now(),now(),id,id FROM mpcrm_data.obj_user`); err != nil {
		t.Fatal(err)
	}
	const sellerUnique = `SELECT count(*) FILTER (WHERE NOT indisunique AND indpred IS NULL)=1
 AND count(*) FILTER (WHERE indisunique AND indpred IS NOT NULL)=CASE WHEN $1::boolean THEN 1 ELSE 0 END
 FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
 WHERE i.indrelid='mpcrm_data.obj_payment'::regclass AND a.attname='a_seller_id'`
	checkSQL(t, pool, sellerUnique, true)
	publish(strings.Replace(upgradePayment, `"unique":true`, `"unique":false`, 1))
	checkSQL(t, pool, sellerUnique, false)
	checkSQL(t, pool, `SELECT count(*)=1 AND bool_and(a_buyer_id IS NULL) FROM mpcrm_data.obj_payment`)
	publish(upgradePayment)
	checkSQL(t, pool, sellerUnique, true)
}

// Use the same definition bytes across an upgrade and its replay. The
// previous full-table constraint has already verified the historical rows.
func TestUpgradeRetainsTombstonesAndReleasesKeys(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	publisher := Executor{Pool: pool}
	table := "obj_line"
	previous := schema.Model{
		Version: schema.RelationIndexVersion,
		Tables:  map[string]map[string]string{table: {"bill": "uuid", "item": "uuid", "title": "text"}},
		Unique:  map[string][][]string{table: {{"bill", "item"}, {"title"}}},
	}
	prior := schema.Publication{Model: previous, Definition: []byte(`"line"`)}
	digest, err := publisher.Apply(ctx, prior)
	if err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `CREATE SCHEMA mpcrm_records;
 CREATE TABLE mpcrm_records.lifecycle(id uuid PRIMARY KEY,deleted_at timestamptz);
 INSERT INTO mpcrm_data.obj_line SELECT gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),v FROM (VALUES('old'),('current')) AS titles(v);
 INSERT INTO mpcrm_records.lifecycle SELECT id,CASE WHEN title='old' THEN now() END FROM mpcrm_data.obj_line`)
	next := schema.Model{
		Version: schema.ActiveUniqueVersion,
		Tables:  map[string]map[string]string{table: {"bill": "uuid", "item": "uuid", "title": "text", "in_trash": "boolean"}},
		Unique:  previous.Unique,
	}
	publish := schema.Publication{Model: next, Definition: prior.Definition, Expected: digest}
	for range 2 {
		got, err := publisher.Apply(ctx, publish)
		if err != nil || got != digest {
			t.Fatal(got, err)
		}
	}
	checkSQL(t, pool, `SELECT count(*)=2 AND bool_and(CASE WHEN title='old' THEN in_trash IS TRUE ELSE in_trash IS NULL END) FROM mpcrm_data.obj_line`)
	checkSQL(t, pool, `SELECT count(*)=2 AND bool_and(pg_get_expr(indpred,indrelid)='(in_trash IS NULL)') FROM pg_index WHERE indrelid='mpcrm_data.obj_line'::regclass AND indisunique AND NOT indisprimary`)
	execSQL(t, pool, `INSERT INTO mpcrm_data.obj_line(id,bill,item,title) SELECT gen_random_uuid(),bill,item,title FROM mpcrm_data.obj_line WHERE title='old'`)
	for _, sql := range []string{
		`UPDATE mpcrm_data.obj_line SET in_trash=NULL WHERE in_trash IS TRUE`,
		`INSERT INTO mpcrm_data.obj_line(id,bill,item) SELECT gen_random_uuid(),bill,item FROM mpcrm_data.obj_line WHERE title='current'`,
		`INSERT INTO mpcrm_data.obj_line(id,title) VALUES(gen_random_uuid(),'current')`,
	} {
		_, err = pool.Exec(ctx, sql)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23505" {
			t.Fatalf("expected duplicate on %s, got %v", sql, err)
		}
	}
	checkSQL(t, pool, `SELECT count(*)=1 FROM mpcrm_data.obj_line WHERE in_trash IS TRUE`)
	if _, err = publisher.Apply(ctx, prior); err == nil {
		t.Fatal("accepted downgrade")
	}
	// Matching index name and keys cannot disguise a different predicate.
	name := schema.IndexName(table, "unique", "title")
	execSQL(t, pool, "DROP INDEX "+qualified(name)+"; CREATE UNIQUE INDEX "+quoted(name)+" ON mpcrm_data.obj_line(title) WHERE in_trash IS TRUE")
	if _, err = CurrentPublication(ctx, pool); err == nil {
		t.Fatal("accepted altered active predicate")
	}
	if _, err = publisher.Apply(ctx, publish); err == nil {
		t.Fatal("replay repaired altered predicate")
	}
}

func TestAddingKeyDuringProjectionUpgradeChecksActiveRowsOnly(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	publisher := Executor{Pool: pool}
	before := schema.Model{Version: schema.RelationIndexVersion, Tables: map[string]map[string]string{"obj_line": {"code": "text"}}}
	digest, err := publisher.Apply(ctx, schema.Publication{Model: before, Definition: []byte(`"before"`)})
	if err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `CREATE SCHEMA mpcrm_records;
 CREATE TABLE mpcrm_records.lifecycle(id uuid PRIMARY KEY,deleted_at timestamptz);
 INSERT INTO mpcrm_data.obj_line SELECT gen_random_uuid(),'same' FROM generate_series(1,2);
 INSERT INTO mpcrm_records.lifecycle SELECT id,NULL FROM mpcrm_data.obj_line`)
	next := schema.Model{Version: schema.ActiveUniqueVersion, Tables: map[string]map[string]string{"obj_line": {"code": "text", "in_trash": "boolean"}}, Unique: map[string][][]string{"obj_line": {{"code"}}}}
	publish := schema.Publication{Model: next, Definition: []byte(`"after"`), Expected: digest, CheckTransition: func([]byte, []byte) error { return nil }}
	_, err = publisher.Apply(ctx, publish)
	var conflict *UniqueConstraintError
	if !errors.As(err, &conflict) || conflict.SQLState != "23505" || conflict.Constraint != schema.IndexName("obj_line", "unique", "code") {
		t.Fatalf("duplicate missing field address: %v", err)
	}
	if got, err := CurrentPublication(ctx, pool); err != nil || got != digest {
		t.Fatal("failed upgrade changed receipt", got, err)
	}
	execSQL(t, pool, `UPDATE mpcrm_records.lifecycle SET deleted_at=now() WHERE id=(SELECT id FROM mpcrm_records.lifecycle LIMIT 1)`)
	if _, err = publisher.Apply(ctx, publish); err != nil {
		t.Fatal(err)
	}
	checkSQL(t, pool, `SELECT count(*)=2 AND count(in_trash)=1 FROM mpcrm_data.obj_line WHERE code='same'`)
}
