package storage

import (
	"context"
	"errors"
	"strings"
	"testing"

	"mpcrm/internal/core/jobs"
)

func TestMissingCopyUsesSharedJobAndRetriesUntilRecovered(t *testing.T) {
	s, r, d, _ := fixture(t)
	ctx := t.Context()
	d.down[r.dirs["r"]] = true
	if _, err := s.Upload(ctx, "files", strings.NewReader("a")); err != nil {
		t.Fatal(err)
	}
	j := jobs.Job{ID: "test", Token: "claim", Kind: RepairKind, Group: "storage"}
	if _, err := s.RepairJob(ctx, j); !errors.Is(err, jobs.ErrKeepRetrying) {
		t.Fatal(err)
	}
	d.down[r.dirs["r"]] = false
	if v, err := s.RepairJob(ctx, j); err != nil || !v.Done || r.job != nil {
		t.Fatal(v, err)
	}
	if v, err := s.RepairJob(context.Background(), j); err != nil || !v.Done {
		t.Fatal("crash after repair must replay without side effects", v, err)
	}
}
