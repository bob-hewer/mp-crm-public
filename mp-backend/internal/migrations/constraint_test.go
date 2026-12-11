package migrations

import (
	"errors"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"

	"mpcrm/internal/core/schema"
	"mpcrm/internal/testutil/metadata"
)

func TestApplyUpdatesConstraintsWithCompatibleRecords(t *testing.T) {
	pool := metadata.Database(t)
	ctx := t.Context()
	spec := peopleModel()
	save := func(revision string) {
		t.Helper()
		_, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: spec, Definition: []byte(revision), CheckTransition: func([]byte, []byte) error { return nil }})
		if err != nil {
			t.Fatal(err)
		}
	}
	save(`"base"`)
	// A new mandatory column needs no backfill on an empty table.
	spec.Tables["people"]["serial"] = "text"
	spec.Required = map[string][]string{"people": {"serial"}}
	spec.Unique = map[string][][]string{"people": {{"serial"}}}
	save(`"serial"`)
	execSQL(t, pool, `INSERT INTO mpcrm_data.people (id,serial,label) VALUES(gen_random_uuid(),'a','Ada'),(gen_random_uuid(),'b','Ben')`)

	spec.Tables["people"]["email"] = "text"
	spec.Required["people"] = []string{"serial", "label"}
	spec.Unique["people"] = [][]string{{"serial"}, {"label"}, {"email"}}
	save(`"constraints enabled"`)
	save(`"constraints enabled"`)
	reject := func(sql, code string) {
		t.Helper()
		_, err := pool.Exec(ctx, sql)
		var cause *pgconn.PgError
		if !errors.As(err, &cause) || cause.Code != code {
			t.Fatalf("expected PostgreSQL error %s, got %v", code, err)
		}
	}
	reject(`INSERT INTO mpcrm_data.people(id,serial,label) VALUES(gen_random_uuid(),'c',NULL)`, "23502")
	reject(`INSERT INTO mpcrm_data.people(id,serial,label) VALUES(gen_random_uuid(),'c','Ada')`, "23505")

	spec.Required["people"] = []string{"serial"}
	spec.Unique["people"] = [][]string{{"serial"}, {"email"}}
	save(`"label constraints disabled"`)
	execSQL(t, pool, `INSERT INTO mpcrm_data.people(id,serial,label) VALUES(gen_random_uuid(),'c',NULL),(gen_random_uuid(),'d','Ada')`)
	reject(`INSERT INTO mpcrm_data.people(id,serial,label) VALUES(gen_random_uuid(),'a',NULL)`, "23505")
	reject(`INSERT INTO mpcrm_data.people(id,serial,boss) VALUES(gen_random_uuid(),'e',gen_random_uuid())`, "23503")
	var rows, unchanged int
	if err := pool.QueryRow(ctx, `SELECT count(*),count(*) FILTER(WHERE (serial,label) IN (('a','Ada'),('b','Ben'))) FROM mpcrm_data.people`).Scan(&rows, &unchanged); err != nil || rows != 4 || unchanged != 2 {
		t.Fatal("old rows lost", rows, unchanged, err)
	}
}

func TestIncompatibleConstraintsRollBackWithoutRepairingRecords(t *testing.T) {
	for _, tc := range []struct{ name, values, code string }{
		{"null in existing column", "NULL,'Ada'", "23502"},
		{"duplicates in existing column", "'Ada','Ada'", "23505"},
		{"new mandatory column", "'Ada','Ben'", "23502"},
		{"value exceeds unique index tuple limit", "(SELECT string_agg(md5(i::text),'') FROM generate_series(1,512) i),'short'", "54000"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pool := metadata.Database(t)
			ctx := t.Context()
			old := peopleModel()
			first, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: old, Definition: []byte(`"original"`)})
			if err != nil {
				t.Fatal(err)
			}
			execSQL(t, pool, `INSERT INTO mpcrm_data.people(id,label) SELECT gen_random_uuid(),val FROM unnest(ARRAY[`+tc.values+`]::text[]) val`)
			snapshot := func() string {
				t.Helper()
				var raw string
				if err := pool.QueryRow(ctx, `SELECT jsonb_agg(to_jsonb(p) ORDER BY id)::text FROM mpcrm_data.people p`).Scan(&raw); err != nil {
					t.Fatal(err)
				}
				return raw
			}
			before := snapshot()
			next := peopleModel()
			next.Tables["people"]["added"] = "text"
			required := "label"
			if tc.name == "new mandatory column" {
				required = "added"
			}
			next.Required = map[string][]string{"people": {required}}
			next.Unique = map[string][][]string{"people": {{"label"}}}
			_, err = (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: []byte(`"proposed"`), CheckTransition: func([]byte, []byte) error { return nil }, Expected: first})
			var cause *pgconn.PgError
			if !errors.Is(err, ErrInvalidModel) || !errors.As(err, &cause) || cause.Code != tc.code {
				t.Fatalf("expected invalid model with SQLSTATE %s, got %v", tc.code, err)
			}
			var unique *UniqueConstraintError
			if tc.code == "23502" {
				if errors.As(err, &unique) {
					t.Fatalf("unexpected unique constraint diagnostic: %v", unique)
				}
			} else if !errors.As(err, &unique) || unique.Table != "people" ||
				unique.Constraint != schema.IndexName("people", "unique", "label") || unique.SQLState != tc.code {
				t.Fatalf("unique constraint diagnostic = %+v", unique)
			}
			if rev, err := CurrentPublication(ctx, pool); err != nil || rev != first {
				t.Fatal("accepted schema or receipt changed after rejection", rev, err)
			}
			if got := snapshot(); got != before {
				t.Fatal("a rejected constraint rewrote records")
			}
		})
	}
}

func TestReplayChecksNameBeforeDroppingAUniqueConstraint(t *testing.T) {
	pool := metadata.Database(t)
	ctx := t.Context()
	m := peopleModel()
	m.Unique = map[string][][]string{"people": {{"label"}}}
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: m, Definition: []byte(`"base"`)}); err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `ALTER TABLE mpcrm_data.people RENAME CONSTRAINT `+constraint(t, pool, "mpcrm_data.people", "u")+` TO operator_key`)
	if _, err := CurrentPublication(ctx, pool); err == nil {
		t.Fatal("accepted a renamed UNIQUE constraint that cannot be safely dropped by its modeled name")
	}
}

func TestReplayChecksAcceptedRelationIndexes(t *testing.T) {
	for name, damage := range map[string]string{
		"missing":     "",
		"wrong order": "CREATE INDEX %s ON mpcrm_data.people (boss,label)",
		"partial":     "CREATE INDEX %s ON mpcrm_data.people (label,boss) WHERE boss IS NOT NULL",
		"include":     "CREATE INDEX %s ON mpcrm_data.people (label) INCLUDE (boss)",
		"expression":  "CREATE INDEX %s ON mpcrm_data.people (lower(label),boss)",
		"order":       "CREATE INDEX %s ON mpcrm_data.people (label DESC,boss)",
	} {
		t.Run(name, func(t *testing.T) {
			pool := metadata.Database(t)
			model := peopleModel()
			model.Version = schema.RelationIndexVersion
			model.Indexes = map[string][][]string{"people": {{"label", "boss"}}}
			def := []byte(`"indexed"`)
			if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: model, Definition: def}); err != nil {
				t.Fatal(err)
			}
			idx := schema.IndexName("people", "lookup", "label", "boss")
			execSQL(t, pool, "DROP INDEX "+qualified(idx))
			if damage != "" {
				execSQL(t, pool, fmt.Sprintf(damage, quoted(idx)))
			}
			if _, err := CurrentPublication(t.Context(), pool); err == nil {
				t.Fatal("accepted altered index")
			}
			if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: model, Definition: def}); err == nil {
				t.Fatal("replay repaired altered index")
			}
		})
	}
}

func TestPhysicalUpgradeCannotRebindUnchangedMetadata(t *testing.T) {
	ctx := t.Context()
	pool := metadata.Database(t)
	initial := peopleModel()
	d := []byte(`"same"`)
	expected, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: initial, Definition: d})
	if err != nil {
		t.Fatal(err)
	}
	next := peopleModel()
	next.Version = schema.RelationIndexVersion
	next.Tables["people"]["new_column"] = "uuid"
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: d, Expected: expected}); err == nil {
		t.Fatal("unrelated same-digest DDL accepted during a version upgrade")
	}
	delete(next.Tables["people"], "new_column")
	next.Indexes = map[string][][]string{"people": {{"boss"}}}
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: d, Expected: expected}); err != nil {
		t.Fatal(err)
	}
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: initial, Definition: d, Expected: expected}); err == nil {
		t.Fatal("implicitly downgraded relation storage version")
	}
	if got, err := CurrentPublication(ctx, pool); err != nil || got != expected {
		t.Fatal("rejected migration changed the receipt", got, err)
	}
}
