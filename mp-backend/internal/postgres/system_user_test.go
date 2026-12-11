package postgres

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/migrations"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

// Use the actual factory schema, constraints and migration transaction. A
// separate database makes the namespace, seed, replay and corruption checks local.
func TestSystemUserInstallationAndReplay(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	catalog, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	model, err := schema.Project(catalog)
	if err != nil {
		t.Fatal(err)
	}
	def, err := json.Marshal(catalog.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	apply := func() {
		t.Helper()
		if _, err := (migrations.Executor{Pool: pool, Reconcile: reconcileSystemUser}).Apply(ctx, schema.Publication{Model: model, Definition: def, CheckTransition: schema.CheckTransition}); err != nil {
			t.Fatal(err)
		}
	}
	apply()
	const id = "00000000-0000-4000-8000-000000000001"
	query := `SELECT u.a_created_at FROM mpcrm_data.obj_user u
 JOIN mpcrm_data.record_identity i ON i.id=u.id AND i.object_key='User'
 WHERE u.id=$1 AND u.a_name='System' AND u.a_user_type='system'
 AND u.a_login IS NULL AND u.a_password_hash IS NULL
 AND u.a_created_at=u.a_updated_at AND u.a_created_by_id=u.id AND u.a_updated_by_id=u.id`
	read := func() time.Time {
		t.Helper()
		var stamp time.Time
		if err := pool.QueryRow(ctx, query, id).Scan(&stamp); err != nil {
			t.Fatal(err)
		}
		return stamp
	}
	installed := read()
	apply()
	if !read().Equal(installed) {
		t.Fatal("replay rewrote System timestamps")
	}
	var system, human int
	if err := pool.QueryRow(ctx, `SELECT count(*) FILTER(WHERE a_user_type='system'), count(*) FILTER(WHERE a_user_type='user') FROM mpcrm_data.obj_user`).Scan(&system, &human); err != nil || system != 1 || human != 0 {
		t.Fatalf("system=%d human=%d err=%v", system, human, err)
	}

	// Each deliberate change lives in a rolled-back transaction. Validation
	// must refuse it without ever filling in a deleted or damaged account.
	for _, tc := range []struct{ name, sql string }{
		{"missing record", `DELETE FROM mpcrm_data.obj_user`},
		{"wrong identity", `UPDATE mpcrm_data.record_identity SET object_key='Other'`},
		{"changed type", `UPDATE mpcrm_data.obj_user SET a_user_type='user'`},
		{"changed name", `UPDATE mpcrm_data.obj_user SET a_name='Renamed'`},
		{"login assigned", `UPDATE mpcrm_data.obj_user SET a_login='system'`},
		{"credential assigned", `UPDATE mpcrm_data.obj_user SET a_password_hash='fixture'`},
		{"changed audit", `UPDATE mpcrm_data.obj_user SET a_updated_at=a_created_at+interval '1 second'`},
		{"second system", `INSERT INTO mpcrm_data.record_identity (id, object_key) VALUES('00000000-0000-4000-8000-000000000002','User');
INSERT INTO mpcrm_data.obj_user (id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
SELECT '00000000-0000-4000-8000-000000000002','Second','system',now(),now(),id,id FROM mpcrm_data.obj_user`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := tx.Rollback(ctx); err != nil && err != pgx.ErrTxClosed {
					t.Error(err)
				}
			}()
			if _, err := tx.Exec(ctx, tc.sql); err != nil {
				t.Fatal(err)
			}
			if err := reconcileSystemUser(ctx, tx, false); err == nil {
				t.Fatal("corrupt System accepted on replay")
			}
			if tc.name == "missing record" {
				var n int
				if err := tx.QueryRow(ctx, `SELECT count(*) FROM mpcrm_data.obj_user`).Scan(&n); err != nil || n != 0 {
					t.Fatalf("deleted account restored silently: n=%d err=%v", n, err)
				}
			}
		})
	}
}
