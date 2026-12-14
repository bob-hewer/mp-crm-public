package migrations

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
	fixture "mpcrm/internal/testutil/metadata"
)

func TestStoredRetypeRequiresConfirmationAndPreservesHistory(t *testing.T) {
	ctx := t.Context()
	pool := fixture.Database(t)
	catalog := func(source string) *metadata.Catalog {
		return upgradedCatalog(t, `{"fields":{"total":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"`+source+`"}}}}}`)
	}
	before, after := catalog("1 + 2"), catalog("Sum {{ 1 + 2 }}")
	executor := Executor{Pool: pool}
	if err := schema.Publish(ctx, before, "", executor.Apply); err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES('00000000-0000-0000-0000-000000000001','User'),('00000000-0000-0000-0000-000000000002','Payment');
 INSERT INTO mpcrm_data.obj_user(id,a_name,a_user_type,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT id,'example','user',now(),now(),id,id FROM mpcrm_data.record_identity WHERE object_key='User';
 INSERT INTO mpcrm_data.obj_payment(id,a_total,a_created_at,a_updated_at,a_created_by_id,a_updated_by_id)
 SELECT '00000000-0000-0000-0000-000000000002',123.456,now(),now(),id,id FROM mpcrm_data.obj_user`)
	confirm := metadata.RetypeConfirmation{Object: "Payment", Field: "total", From: "decimal", To: "text", Irreversible: true}
	wrong := confirm
	wrong.From = "integer"
	for _, approvals := range [][]metadata.RetypeConfirmation{nil, {wrong}, {confirm, confirm}} {
		err := schema.Publish(ctx, after, before.Digest(), executor.Apply, approvals...)
		if err == nil {
			t.Fatal("unconfirmed change was accepted")
		}
		if len(approvals) == 0 {
			issue, ok := metadata.ObjectChangeIssue(err)
			if !ok || issue.Code != "migration_required" || issue.Field != "total" || issue.Params["from"] != "decimal" || issue.Params["to"] != "text" || issue.Params["irreversible"] != true {
				t.Fatal(issue, err)
			}
		}
	}
	if err := schema.Publish(ctx, after, after.Digest(), executor.Apply, confirm); !errors.Is(err, ErrPublicationConflict) {
		t.Fatal(err)
	}
	failed := errors.New("rebuild failed")
	executor.Reconcile = func(context.Context, pgx.Tx, bool) error { return failed }
	if err := schema.Publish(ctx, after, before.Digest(), executor.Apply, confirm); !errors.Is(err, failed) {
		t.Fatal(err)
	}
	checkSQL(t, pool, `SELECT a_total=123.456 FROM mpcrm_data.obj_payment`)
	executor.Reconcile = nil
	if err := schema.Publish(ctx, after, before.Digest(), executor.Apply, confirm); err != nil {
		t.Fatal(err)
	}
	if err := schema.Publish(ctx, after, after.Digest(), executor.Apply); err != nil {
		t.Fatal(err)
	}
	checkSQL(t, pool, `SELECT pg_typeof(a_total)='text'::regtype AND a_total IS NULL AND EXISTS (SELECT FROM jsonb_each(to_jsonb(p)) WHERE key LIKE 'archive_%' AND value='123.456'::jsonb) FROM mpcrm_data.obj_payment p`)

	// Returning to a previous definition does not restore its archived
	// values. Reusing the same digest must keep each capture separate.
	reverse := metadata.RetypeConfirmation{Object: "Payment", Field: "total", From: "text", To: "decimal", Irreversible: true}
	if err := schema.Publish(ctx, before, after.Digest(), executor.Apply, reverse); err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `UPDATE mpcrm_data.obj_payment SET a_total=246.8`)
	if err := schema.Publish(ctx, after, before.Digest(), executor.Apply, confirm); err != nil {
		t.Fatal(err)
	}
	// Permission-only publications must keep both earlier captures without
	// treating the absent archive columns in a fresh projection as a change.
	checked := false
	executor.ReconcileACL = func(context.Context, pgx.Tx) error {
		checked = true
		return nil
	}
	if err := schema.Publish(ctx, after, after.Digest(), executor.Apply); err != nil || !checked {
		t.Fatalf("ACL publication after retype: checked=%v err=%v", checked, err)
	}
	checked = false
	if err := schema.Publish(ctx, before, after.Digest(), executor.Apply); err == nil || checked {
		t.Fatalf("ACL path accepted a real type change: checked=%v err=%v", checked, err)
	}
	checkSQL(t, pool, `SELECT a_total IS NULL AND (SELECT count(*) FROM jsonb_each(to_jsonb(p)) WHERE key LIKE 'archive_%' AND value IN ('123.456'::jsonb,'246.8'::jsonb))=2 FROM mpcrm_data.obj_payment p`)
}
