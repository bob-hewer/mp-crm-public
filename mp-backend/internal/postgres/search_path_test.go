package postgres

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/config"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/migrations"
	testmetadata "mpcrm/internal/testutil/metadata"
)

// Change only this fixture's database defaults. No cluster role or application
// database is created or modified outside the disposable database.
func TestSessionSchemaSurvivesMetadataPublicationWithConflictingSearchPath(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	t.Setenv("PGOPTIONS", "")
	db := testmetadata.Database(t)
	const appSchema = `tenant, "sessions"`
	const extraSchema = `auxiliary, "tenant"`
	extra := pgx.Identifier{extraSchema}.Sanitize()
	name := pgx.Identifier{appSchema}.Sanitize()
	cfg := db.Config().ConnConfig
	if _, err := db.Exec(ctx, "CREATE SCHEMA "+name); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "CREATE SCHEMA "+extra); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "ALTER DATABASE "+pgx.Identifier{cfg.Database}.Sanitize()+" SET search_path TO mpcrm_filestore, mpcrm_records, mpcrm_data, mpcrm_iam, "+name+", "+extra+", public"); err != nil {
		t.Fatal(err)
	}
	svc, err := Open(ctx, config.PostgresConfig{Host: cfg.Host, Port: int(cfg.Port), Password: cfg.Password, User: cfg.User, Database: cfg.Database})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { svc.Close() })
	repo := svc.SessionRepository()
	if err := repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	original, err := repo.Identity(ctx)
	if err != nil {
		t.Fatal(err)
	}
	before, err := svc.sessionPool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer before.Release()
	if _, err := db.Exec(ctx, "CREATE SCHEMA mpcrm_iam; CREATE SCHEMA mpcrm_records; CREATE SCHEMA mpcrm_filestore"); err != nil {
		t.Fatal(err)
	}
	model := schema.Model{Tables: map[string]map[string]string{"obj_event": {}}}
	if _, err := (migrations.Executor{Pool: svc.sessionPool}).Apply(ctx, schema.Publication{Model: model, Definition: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}

	// Keep both existing sessions leased so the next acquisition opens a
	// separate backend after the catalog has created its schema.
	publisher, err := svc.sessionPool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer publisher.Release()
	after, err := svc.sessionPool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for label, c := range map[string]*pgx.Conn{"preexisting": before.Conn(), "publishing": publisher.Conn(), "new": after.Conn()} {
		var current string
		var path []string
		err := c.QueryRow(ctx, `SELECT pg_catalog.current_schema(),pg_catalog.current_schemas(false)::text[]`).Scan(&current, &path)
		if err != nil || current != appSchema || !slices.Equal(path, []string{appSchema, extraSchema, "public"}) {
			t.Errorf("%s connection switched IAM schema to %q, effective path %q (%v)", label, current, path, err)
		}
	}
	after.Release()
	if id, err := repo.Identity(ctx); err != nil || id != original {
		t.Fatal("lost access to the accepted session guard", id, err)
	}
	if err := repo.Check(ctx); err != nil {
		t.Fatalf("session schema or notification hooks changed after publication: %v", err)
	}

}

func TestExcludeMetadataSearchPathKeepsOtherPolicy(t *testing.T) {
	for _, tc := range []struct{ path, user, want string }{
		{`"$user", public`, "mpcrm_data", "public"},
		{`"$user", mpcrm_data, mpcrm_iam, public`, "mpcrm_iam", "public"},
		{`"MPCRM_IAM", "mpcrm_iam", MPCRM_IAM, public`, "app", `"MPCRM_IAM", public`},
		{`mpcrm_data, mpcrm_iam`, "app", ""},
		{`"$user", public`, "application", `"$user", public`},
		{`"MPCRM_DATA", mpcrm_data, "has,comma", "in""side", future`, "app", `"MPCRM_DATA", "has,comma", "in""side", future`},
		{`mpcrm_data`, "app", ""},
		{`future`, "app", "future"},
	} {
		t.Run(tc.path+"/"+tc.user, func(t *testing.T) {
			if got := excludeMetadataSearchPath(tc.path, tc.user); got != tc.want {
				t.Fatalf("path %q, want %q", got, tc.want)
			}
		})
	}
}
