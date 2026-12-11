package migrations

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/testutil/metadata"
)

func TestApplyUpdatesConstraintsWithCompatibleRecords(t *testing.T) {
	pool := metadata.Database(t)
	ctx := t.Context()
	spec := peopleModel()
	save := func(revision string) {
		t.Helper()
		_, err := Apply(ctx, pool, spec, []byte(revision), func([]byte, []byte) error { return nil }, nil)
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
			first, err := Apply(ctx, pool, old, []byte(`"original"`), nil, nil)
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
			_, err = ApplyExpected(ctx, pool, next, []byte(`"proposed"`), func([]byte, []byte) error { return nil }, nil, first)
			var cause *pgconn.PgError
			if !errors.Is(err, ErrInvalidModel) || !errors.As(err, &cause) || cause.Code != tc.code {
				t.Fatalf("expected invalid model with SQLSTATE %s, got %v", tc.code, err)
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
	if _, err := Apply(ctx, pool, m, []byte(`"base"`), nil, nil); err != nil {
		t.Fatal(err)
	}
	execSQL(t, pool, `ALTER TABLE mpcrm_data.people RENAME CONSTRAINT `+constraint(t, pool, "mpcrm_data.people", "u")+` TO operator_key`)
	if _, err := CurrentPublication(ctx, pool); err == nil {
		t.Fatal("accepted a renamed UNIQUE constraint that cannot be safely dropped by its modeled name")
	}
}
