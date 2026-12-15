package migrations

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/schema"
	"mpcrm/internal/testutil/metadata"
)

type catalogQueryCount struct{ calls int }

func (c *catalogQueryCount) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.calls++
	return ctx
}
func (*catalogQueryCount) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestCatalogVerificationUsesFixedQueriesAndLocksEveryTable(t *testing.T) {
	pool := metadata.Database(t)
	ctx := t.Context()
	counter := new(catalogQueryCount)
	cfg := pool.Config().ConnConfig
	cfg.Tracer = counter
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)

	model := peopleModel()
	model.Version = schema.RelationIndexVersion
	verify := func() int {
		t.Helper()
		_, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{
			Model: model, Definition: fmt.Appendf(nil, `{"tables":%d}`, len(model.Tables)),
			CheckTransition: func([]byte, []byte) error { return nil },
		})
		if err != nil {
			t.Fatal(err)
		}
		tx, err := conn.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		counter.calls = 0
		if _, err := verifyCatalog(ctx, tx, model); err != nil {
			t.Fatal(err)
		}
		calls := counter.calls
		var locked int
		err = tx.QueryRow(ctx, `SELECT count(*) FROM pg_catalog.pg_locks l
 JOIN pg_catalog.pg_class c ON c.oid=l.relation
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE l.pid=pg_backend_pid() AND l.locktype='relation' AND l.mode='AccessShareLock' AND l.granted
 AND n.nspname='mpcrm_data' AND c.relkind='r' AND c.relname<>'publication_state'`).Scan(&locked)
		if err != nil || locked != len(model.Tables) {
			t.Fatalf("locked %d of %d accepted tables: %v", locked, len(model.Tables), err)
		}
		return calls
	}
	one := verify()
	for i := range 15 {
		table := fmt.Sprintf("team%d", i)
		model.Tables[table] = map[string]string{"label": "text", "boss": "uuid"}
		model.References[table] = map[string]string{"boss": "people"}
	}
	many := verify()
	t.Logf("catalog verification queries for 1 and 16 tables: %d and %d", one, many)
	if many > one {
		t.Errorf("verification queries grew with the table count: one=%d many=%d", one, many)
	}
}

func TestCatalogRejectsDriftAmongTablesWithMatchingColumnNames(t *testing.T) {
	for name, damage := range map[string]string{
		"missing column": "ALTER TABLE mpcrm_data.teams DROP COLUMN label",
		"wrong target":   "ALTER TABLE mpcrm_data.teams DROP CONSTRAINT teams_boss_fkey, ADD FOREIGN KEY (boss) REFERENCES mpcrm_data.teams(id)",
		"no constraints": "ALTER TABLE mpcrm_data.teams DROP CONSTRAINT teams_boss_fkey, DROP CONSTRAINT %s",
	} {
		t.Run(name, func(t *testing.T) {
			pool := metadata.Database(t)
			model := peopleModel()
			model.Tables["teams"] = map[string]string{"label": "text", "boss": "uuid"}
			model.References["teams"] = map[string]string{"boss": "people"}
			if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: model, Definition: []byte(`{}`)}); err != nil {
				t.Fatal(err)
			}
			if name == "no constraints" {
				damage = fmt.Sprintf(damage, constraint(t, pool, "mpcrm_data.teams", "p"))
			}
			execSQL(t, pool, damage)
			if _, err := CurrentPublication(t.Context(), pool); err == nil || !strings.Contains(err.Error(), "teams") {
				t.Fatalf("expected a schema mismatch on teams, got %v", err)
			}
		})
	}
}
