// Package metadata supplies isolated PostgreSQL databases for metadata integration tests.
package metadata

import (
	"context"
	"crypto/rand"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Database creates an empty database for t. The opt-in role needs CREATEDB.
// Tests create no objects in the supplied maintenance database.
func Database(t *testing.T) *pgxpool.Pool {
	t.Helper()
	return DatabaseFromTemplate(t, "template0")
}

// DatabaseFromTemplate prepares a second, independent fixture preserving the
// source database's object OIDs. Close connections to the test source first.
func DatabaseFromTemplate(t *testing.T, source string) *pgxpool.Pool {
	t.Helper()
	url := os.Getenv("MPCRM_TEST_METADATA_DATABASE_URL")
	if url == "" {
		t.Skip("set MPCRM_TEST_METADATA_DATABASE_URL to test on a disposable PostgreSQL cluster")
	}
	ctx := t.Context()
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	admin, err := pgxpool.NewWithConfig(ctx, cfg.Copy())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	name := "mpcrm_metadata_test_" + strings.ToLower(rand.Text())
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{name}.Sanitize()+" TEMPLATE "+pgx.Identifier{source}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err := admin.Exec(ctx, "DROP DATABASE "+pgx.Identifier{name}.Sanitize()); err != nil {
			t.Error(err)
		}
	})
	cfg.ConnConfig.Database = name
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}
