package postgres

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/records"
)

type linkQueries struct {
	countRecordQueries
	identity, version, members atomic.Int64
}

func (q *linkQueries) TraceQueryStart(ctx context.Context, conn *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	switch {
	case strings.Contains(d.SQL, "FOR SHARE OF u,i"):
		q.identity.Add(1)
	case strings.Contains(d.SQL, "FOR UPDATE OF l"):
		q.version.Add(1)
	case strings.HasPrefix(d.SQL, "SELECT ") && strings.Contains(d.SQL, edgeTable("Box", "links")) && len(d.Args) == 1:
		q.members.Add(1)
	}
	return q.countRecordQueries.TraceQueryStart(ctx, conn, d)
}

func TestChangeLinkReusesOnlyTransactionLocalChecks(t *testing.T) {
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Box.json": {Data: []byte(`{"fields":{"links":{"type":"relation_many"}},"relations":{"links":{"targets":["Box"]}}}`)}})
	ctx := t.Context()
	a := fCreate(t, repo, p, "Box", map[string]any{"name": "a"})
	b := fCreate(t, repo, p, "Box", map[string]any{"name": "b"})
	target := records.Ref{Object: "Box", ID: b.ID}
	tr := new(linkQueries)
	cfg := pool.Config()
	cfg.ConnConfig.Tracer = tr
	traced, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer traced.Close()
	r := (&Service{sessionPool: traced}).Records(repo.snapshot)
	for _, add := range []bool{true, false} {
		tr.identity.Store(0)
		tr.version.Store(0)
		tr.members.Store(0)
		tr.n.Store(0)
		row, err := r.ChangeLink(ctx, p, "Box", a.ID, "links", target, add, a.Version)
		if err != nil || row.Version != a.Version+1 {
			t.Fatal(row, err)
		}
		// Both the pre-write membership and the final projection must remain
		// available. The final membership verification is limited to the pair.
		if tr.identity.Load() != 1 || tr.version.Load() != 1 || tr.members.Load() > 2 {
			t.Errorf("add=%v: identity=%d version=%d full membership reads=%d", add, tr.identity.Load(), tr.version.Load(), tr.members.Load())
		}
		t.Logf("add=%v: %d queries", add, tr.n.Load())
		if _, err := r.ChangeLink(ctx, p, "Box", a.ID, "links", target, add, a.Version); !errors.Is(err, records.ErrVersionConflict) {
			t.Fatal("stale no-op accepted", err)
		}
		a = row
	}
	if err := r.run(ctx, p, func(tx *recordTx) error {
		if err := tx.allow("Box", "read"); err != nil {
			return err
		}
		return tx.allow("Box", "unknown")
	}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unknown action after successful authorization", err)
	}
}
