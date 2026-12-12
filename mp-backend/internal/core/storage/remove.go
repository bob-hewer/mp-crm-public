package storage

import (
	"context"
	"errors"
	"sync"

	"mpcrm/internal/core/records/identity"
)

// Deletion is an optional driver capability. Ordinary transfer and health
// checks can operate without it, but a missing capability cannot confirm GC.
type blobRemover interface {
	Remove(context.Context, Config, string) error
}

func (a *Adapters) Remove(ctx context.Context, c Config, key string) error {
	driver, ok := a.byType[c.Type].(blobRemover)
	if !ok {
		return ErrUnavailable
	}
	return driver.Remove(ctx, c, key)
}

// RemoveBlobs consumes a file reserved for deletion by the caller's durable
// cleanup plan. Use both original assignments, including any interrupted PUT
// whose ready bit was never committed. Missing objects are safe to retry.
func (s *Service) RemoveBlobs(ctx context.Context, f File) error {
	if f.Purpose != Files || !identity.Valid(f.ID) || f.PrimaryID == "" || f.PrimaryID == f.ReplicaID {
		return ErrInvalid
	}
	driver, ok := s.driver.(blobRemover)
	if !ok {
		return ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, transferTimeout)
	defer cancel()
	var wg sync.WaitGroup
	var failures [2]error
	for i, id := range []string{f.PrimaryID, f.ReplicaID} {
		if id == "" {
			continue
		}
		wg.Go(func() {
			connection, err := s.repo.GetConnection(ctx, id)
			if err == nil {
				err = driver.Remove(ctx, connection.Config, blobKey(f))
			}
			if err != nil {
				failures[i] = ErrUnavailable
			}
		})
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return err
	}
	return errors.Join(failures[:]...)
}
