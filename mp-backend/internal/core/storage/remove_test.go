package storage

import (
	"context"
	"errors"
	"sync"
	"testing"

	"mpcrm/internal/core/records/identity"
)

type removingDriver struct {
	*diskDriver
	mu    sync.Mutex
	calls map[string]string
	fail  string
}

func (d *removingDriver) Remove(_ context.Context, c Config, key string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls[c.Root] = key
	if c.Root == d.fail {
		return errors.New("private credentials")
	}
	return nil
}

func TestRemoveBlobsUsesBothReservedDestinations(t *testing.T) {
	ctx := t.Context()
	s, repo, d, _ := fixture(t)
	f := File{ID: identity.New(), Purpose: Files, PrimaryID: "p", ReplicaID: "r"}
	repo.assignment = Assignment{Purpose: Files, PrimaryID: "other"}
	if err := s.RemoveBlobs(ctx, f); !errors.Is(err, ErrUnavailable) {
		t.Fatal("missing capability", err)
	}
	cleanup := &removingDriver{diskDriver: d, calls: map[string]string{}, fail: repo.dirs["p"]}
	s.driver = cleanup
	if err := s.RemoveBlobs(ctx, f); !errors.Is(err, ErrUnavailable) || err.Error() != ErrUnavailable.Error() {
		t.Fatal("partial failure", err)
	}
	if cleanup.calls[repo.dirs["p"]] != blobKey(f) || cleanup.calls[repo.dirs["r"]] != blobKey(f) {
		t.Fatal(cleanup.calls)
	}
	cleanup.fail = ""
	if err := s.RemoveBlobs(ctx, f); err != nil {
		t.Fatal(err)
	}
	clear(cleanup.calls)
	for _, invalid := range []File{{ID: f.ID, Purpose: Backups, PrimaryID: "p"}, {ID: "..", Purpose: Files, PrimaryID: "p"}, {ID: f.ID, Purpose: Files}} {
		if err := s.RemoveBlobs(ctx, invalid); !errors.Is(err, ErrInvalid) || len(cleanup.calls) > 0 {
			t.Fatal(invalid, err)
		}
	}
}
