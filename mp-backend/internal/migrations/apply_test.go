package migrations

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/core/schema"
	"mpcrm/internal/testutil/metadata"
)

func peopleModel() schema.Model {
	return schema.Model{Tables: map[string]map[string]string{"people": {"label": "text", "boss": "uuid"}}, References: map[string]map[string]string{"people": {"boss": "people"}}}
}
func execSQL(t *testing.T, pool *pgxpool.Pool, sql string) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), sql); err != nil {
		t.Fatal(err)
	}
}

func TestApplyPersistsOneVerifiedPublication(t *testing.T) {
	pool := metadata.Database(t)
	ctx := t.Context()
	execSQL(t, pool, `CREATE TABLE public.people (id text PRIMARY KEY); INSERT INTO public.people VALUES ('unmanaged')`)
	initial := peopleModel()
	v1 := []byte(`{"version":1,"value":1e2}`)
	v2 := []byte(`{"version":2}`)
	firstCalls := 0
	reconcile := func(ctx context.Context, tx pgx.Tx, first bool) error {
		if first != (firstCalls == 0) {
			return fmt.Errorf("incorrect first-install flag")
		}
		firstCalls++
		return nil
	}
	digest, err := (Executor{Pool: pool, Reconcile: reconcile}).Apply(ctx, schema.Publication{Model: initial, Definition: v1})
	if err != nil {
		t.Fatal(err)
	}
	again, err := (Executor{Pool: pool, Reconcile: reconcile}).Apply(ctx, schema.Publication{Model: initial, Definition: v1})
	if err != nil || digest != again || len(digest) != 64 || firstCalls != 2 {
		t.Fatalf("replay: %q, %v, calls=%d", again, err, firstCalls)
	}
	execSQL(t, pool, `INSERT INTO mpcrm_data.people (id,label) VALUES ('00000000-0000-0000-0000-000000000001','Ada')`)
	next := peopleModel()
	next.Tables["people"]["birthday"] = "date"
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: v1}); err == nil {
		t.Fatal("definition replay accepted a different physical model")
	}
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: v2}); err == nil {
		t.Fatal("changed definition accepted without semantic check")
	}
	check := func(prev, next []byte) error {
		if string(prev) != string(v1) || string(next) != string(v2) {
			return fmt.Errorf("definition bytes changed")
		}
		return nil
	}
	refused := errors.New("requires explicit conversion")
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: v2, CheckTransition: func([]byte, []byte) error { return refused }}); !errors.Is(err, refused) {
		t.Fatal("semantic mismatch was not reported", err)
	}
	failed := errors.New("seed failed")
	if _, err := (Executor{Pool: pool, Reconcile: func(context.Context, pgx.Tx, bool) error { return failed }}).Apply(ctx, schema.Publication{Model: next, Definition: v2, CheckTransition: check}); !errors.Is(err, failed) {
		t.Fatal("expected seed rollback", err)
	}
	var columns, revisions int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema='mpcrm_data' AND table_name='people' AND column_name='birthday'),(SELECT count(*) FROM mpcrm_data.publication_state)`).Scan(&columns, &revisions); err != nil || columns != 0 || revisions != 1 {
		t.Fatal("partial migration persisted", columns, revisions, err)
	}
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: next, Definition: v2, CheckTransition: check}); err != nil {
		t.Fatal(err)
	}
	var ok bool
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM mpcrm_data.people WHERE label='Ada' AND birthday IS NULL)=1 AND (SELECT count(*) FROM public.people WHERE id='unmanaged')=1 AND (SELECT count(*) FROM mpcrm_data.publication_state)=1`).Scan(&ok); err != nil || !ok {
		t.Fatal("lost rows or incorrect current publication", err)
	}
}

func TestApplyRefusesAdoption(t *testing.T) {
	pool := metadata.Database(t)
	execSQL(t, pool, `CREATE SCHEMA mpcrm_data; CREATE TABLE mpcrm_data.people(id uuid PRIMARY KEY)`)
	if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: peopleModel(), Definition: []byte(`{}`)}); err == nil {
		t.Fatal("adopted unmanaged table")
	}
	var untouched bool
	if err := pool.QueryRow(t.Context(), `SELECT to_regclass('mpcrm_data.publication_state') IS NULL AND to_regclass('mpcrm_data.people') IS NOT NULL`).Scan(&untouched); err != nil || !untouched {
		t.Fatal("modified unrelated schema", err)
	}
}

func TestApplyRejectsDriftOnReplay(t *testing.T) {
	for label, sql := range map[string]string{
		"dropped table":           "DROP TABLE mpcrm_data.people",
		"replaced table":          "ALTER TABLE mpcrm_data.people RENAME TO old_people; CREATE TABLE mpcrm_data.people (id uuid PRIMARY KEY,label text,boss uuid REFERENCES mpcrm_data.people(id)); DROP TABLE mpcrm_data.old_people",
		"replaced column":         "ALTER TABLE mpcrm_data.people DROP COLUMN label; ALTER TABLE mpcrm_data.people ADD COLUMN label text",
		"type":                    "ALTER TABLE mpcrm_data.people ALTER COLUMN label TYPE varchar(30)",
		"nullability":             "ALTER TABLE mpcrm_data.people ALTER COLUMN label SET NOT NULL",
		"extra column":            "ALTER TABLE mpcrm_data.people ADD COLUMN extra text",
		"removed primary key":     "ALTER TABLE mpcrm_data.people DROP CONSTRAINT %s CASCADE",
		"foreign key":             "ALTER TABLE mpcrm_data.people DROP CONSTRAINT people_boss_fkey; ALTER TABLE mpcrm_data.people ADD FOREIGN KEY (boss) REFERENCES mpcrm_data.people(id) ON DELETE CASCADE",
		"empty publication state": "TRUNCATE mpcrm_data.publication_state",
	} {
		t.Run(label, func(t *testing.T) {
			pool := metadata.Database(t)
			m := peopleModel()
			d := []byte(`{"n":1}`)
			if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: m, Definition: d}); err != nil {
				t.Fatal(err)
			}
			if label == "removed primary key" {
				sql = fmt.Sprintf(sql, constraint(t, pool, "mpcrm_data.people", "p"))
			}
			execSQL(t, pool, sql)
			if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: m, Definition: d}); err == nil {
				t.Fatal("replay accepted schema drift")
			}
		})
	}
}

func TestApplyCreatesReferenceIntegrity(t *testing.T) {
	pool := metadata.Database(t)
	ctx := t.Context()
	m := schema.Model{Tables: map[string]map[string]string{"identities": {"kind": "text"}, "people": {}, "edges": {"source": "uuid", "target": "uuid"}},
		References: map[string]map[string]string{"people": {"id": "identities"}, "edges": {"source": "people", "target": "identities"}}, Required: map[string][]string{"edges": {"source", "target"}, "identities": {"kind"}}, Unique: map[string][][]string{"edges": {{"source", "target"}}}}
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: m, Definition: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}
	id := "'00000000-0000-0000-0000-000000000001'"
	id2 := "'00000000-0000-0000-0000-000000000002'"
	if _, err := pool.Exec(ctx, "INSERT INTO mpcrm_data.people VALUES ("+id+")"); err == nil {
		t.Fatal("object without identity accepted")
	}
	execSQL(t, pool, "INSERT INTO mpcrm_data.identities VALUES ("+id+",'people'); INSERT INTO mpcrm_data.people VALUES ("+id+")")
	if _, err := pool.Exec(ctx, "INSERT INTO mpcrm_data.edges(id) VALUES ("+id+")"); err == nil {
		t.Fatal("edge without endpoints accepted")
	}
	execSQL(t, pool, "INSERT INTO mpcrm_data.edges(id,source,target) VALUES ("+id+","+id+","+id+")")
	if _, err := pool.Exec(ctx, "INSERT INTO mpcrm_data.edges(id,source,target) VALUES ("+id2+","+id+","+id+")"); err == nil {
		t.Fatal("duplicate edge accepted")
	}
	execSQL(t, pool, "ALTER TABLE mpcrm_data.edges DROP CONSTRAINT "+constraint(t, pool, "mpcrm_data.edges", "u"))
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: m, Definition: []byte(`{}`)}); err == nil {
		t.Fatal("missing unique key accepted on replay")
	}
}

func TestConcurrentApplySeesCommittedDefinition(t *testing.T) {
	pool := metadata.Database(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	initial := peopleModel()
	updated := peopleModel()
	updated.Tables["people"]["email"] = "text"
	first := []byte(`{"revision":1}`)
	second := []byte(`{"revision":2}`)
	entered := make(chan struct{})
	release := make(chan struct{})
	result := make(chan error, 2)
	go func() {
		_, err := (Executor{Pool: pool, Reconcile: func(context.Context, pgx.Tx, bool) error {
			close(entered)
			select {
			case <-release:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}}).Apply(ctx, schema.Publication{Model: initial, Definition: first})
		result <- err
	}()
	select {
	case <-entered:
	case err := <-result:
		t.Fatal("first migration failed", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	go func() {
		_, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: updated, Definition: second, CheckTransition: func(previous, desired []byte) error {
			if string(previous) != string(first) || string(desired) != string(second) {
				return fmt.Errorf("incorrect baseline")
			}
			return nil
		}})
		result <- err
	}()
	// Observe the second transaction waiting on our database-scoped lock. A
	// scheduling delay alone would also pass if the two migrations never overlapped.
	for {
		var waiting bool
		err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_locks
   WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database()))`).Scan(&waiting)
		if err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(5 * time.Millisecond):
		}
	}
	close(release)
	for range 2 {
		if err := <-result; err != nil {
			t.Fatal(err)
		}
	}
	var revisions int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_data.publication_state`).Scan(&revisions); err != nil || revisions != 1 {
		t.Fatal("incorrect current publication row count", revisions, err)
	}
}

func TestUserTablesCanUsePostgresDefaultIndexNames(t *testing.T) {
	pool := metadata.Database(t)
	m := schema.Model{Tables: map[string]map[string]string{"obj_user": {"a_login": "text"}}, Unique: map[string][][]string{"obj_user": {{"a_login"}}}}
	if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: m, Definition: []byte(`{"revision":1}`)}); err != nil {
		t.Fatal(err)
	}
	// UserPkey and UserALoginKey are legal logical object keys.
	m.Tables["obj_user_pkey"] = map[string]string{}
	m.Tables["obj_user_a_login_key"] = map[string]string{}
	m.Tables["publication_state_pkey"] = map[string]string{}
	if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: m, Definition: []byte(`{"revision":2}`), CheckTransition: func([]byte, []byte) error { return nil }}); err != nil {
		t.Fatal(err)
	}
}

func TestApplyRejectsUnrecognizedOrDamagedPublication(t *testing.T) {
	for name, sql := range map[string]string{
		"new storage vocabulary":         `UPDATE mpcrm_data.publication_state SET model=model || '{"physicalBindings":{}}'`,
		"wrong model spelling":           `UPDATE mpcrm_data.publication_state SET model=(model - 'tables') || jsonb_build_object('Tables',model->'tables')`,
		"optional model explicitly null": `UPDATE mpcrm_data.publication_state SET model=model || '{"unique":null}'`,
		"removed state primary key":      `ALTER TABLE mpcrm_data.publication_state DROP CONSTRAINT %s`,
		"weakened singleton check":       `ALTER TABLE mpcrm_data.publication_state DROP CONSTRAINT publication_state_singleton_check; ALTER TABLE mpcrm_data.publication_state ADD CHECK (singleton OR NOT singleton)`,
		"modified definition":            `UPDATE mpcrm_data.publication_state SET definition='{"tampered":true}'`,
		"modified fingerprint":           `UPDATE mpcrm_data.publication_state SET catalog_fingerprint='unexpected'`,
		"extra state column":             `ALTER TABLE mpcrm_data.publication_state ADD COLUMN interpretation_version int`,
	} {
		t.Run(name, func(t *testing.T) {
			pool := metadata.Database(t)
			m := peopleModel()
			d := []byte(`{}`)
			if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: m, Definition: d}); err != nil {
				t.Fatal(err)
			}
			if name == "removed state primary key" {
				sql = fmt.Sprintf(sql, constraint(t, pool, "mpcrm_data.publication_state", "p"))
			}
			execSQL(t, pool, sql)
			if _, err := (Executor{Pool: pool}).Apply(t.Context(), schema.Publication{Model: m, Definition: d}); err == nil {
				t.Fatal("replay accepted unsupported or damaged publication")
			}
			if _, err := CurrentPublication(t.Context(), pool); err == nil {
				t.Fatal("recovery read accepted damaged publication")
			}
		})
	}
}
func constraint(t *testing.T, pool *pgxpool.Pool, table, kind string) string {
	t.Helper()
	var name string
	if err := pool.QueryRow(t.Context(), `SELECT conname::text FROM pg_catalog.pg_constraint WHERE conrelid=$1::regclass AND contype::text=$2`, table, kind).Scan(&name); err != nil {
		t.Fatal(err)
	}
	return pgx.Identifier{name}.Sanitize()
}

func TestOnePublicationStateReplacesPreviousDefinition(t *testing.T) {
	pool := metadata.Database(t)
	ctx := t.Context()
	first, second := []byte(`{"name":"old"}`), []byte(`{"name":"new"}`)
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: peopleModel(), Definition: first}); err != nil {
		t.Fatal(err)
	}
	want, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: peopleModel(), Definition: second, CheckTransition: func([]byte, []byte) error { return nil }})
	if err != nil {
		t.Fatal(err)
	}
	var count int
	var actual, digest string
	if err = pool.QueryRow(ctx, `SELECT count(*),min(definition::text),min(digest) FROM mpcrm_data.publication_state`).Scan(&count, &actual, &digest); err != nil || count != 1 || actual != string(second) || digest != want {
		t.Fatal("expected only the current publication", count, actual, digest, err)
	}
}

func TestExpectedPublicationAllowsOnlyOneSaveFromTheSameDigest(t *testing.T) {
	pool := metadata.Database(t)
	ctx := t.Context()
	current, err := CurrentPublication(ctx, pool)
	if err != nil || current != "" {
		t.Fatal("empty database", current, err)
	}
	var untouched bool
	if err = pool.QueryRow(ctx, `SELECT pg_catalog.to_regnamespace('mpcrm_data') IS NULL`).Scan(&untouched); err != nil || !untouched {
		t.Fatal("reading created a namespace", err)
	}
	m := peopleModel()
	accepted, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: m, Definition: []byte(`{"label":"base"}`)})
	if err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 2)
	start := make(chan struct{})
	documents := []string{`{"label":"one"}`, `{"label":"two"}`}
	for _, s := range documents {
		go func() {
			<-start
			_, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: m, Definition: []byte(s), CheckTransition: func(before, after []byte) error { return nil }, Expected: accepted})
			result <- err
		}()
	}
	close(start)
	a, b := <-result, <-result
	if !(a == nil && errors.Is(b, ErrPublicationConflict) || b == nil && errors.Is(a, ErrPublicationConflict)) {
		t.Fatalf("expected one winning save and one reported conflict: %v, %v", a, b)
	}
	var raw string
	if err := pool.QueryRow(ctx, `SELECT definition::text FROM mpcrm_data.publication_state`).Scan(&raw); err != nil || raw != documents[0] && raw != documents[1] {
		t.Fatal(raw, err)
	}
	if got, err := CurrentPublication(ctx, pool); err != nil || got != digestOf([]byte(raw)) {
		t.Fatal("recovery digest", got, err)
	}
	if _, err := (Executor{Pool: pool}).Apply(ctx, schema.Publication{Model: m, Definition: []byte(raw), Expected: accepted}); !errors.Is(err, ErrPublicationConflict) {
		t.Fatal("stale exact replay accepted", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO mpcrm_data.publication_state SELECT false,digest,definition,model,catalog_fingerprint FROM mpcrm_data.publication_state`); err == nil {
		t.Fatal("table admitted a second row")
	}
}
