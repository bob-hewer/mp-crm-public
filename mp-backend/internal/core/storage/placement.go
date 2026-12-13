package storage

import (
	"context"
	"errors"
	"sync"
)

// CopyPlacement prepares a reserved key on the file's original destinations.
// The caller owns the key switch and retirement of the previous placement.
// Do not change readiness or queue repairs for the live key during this copy.
func (s *Service) CopyPlacement(ctx context.Context, f File, nextKey string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	next := f
	next.BlobKey = nextKey
	next.FolderID = "" // The destination may be staging or a different record during a merge.
	if f.Purpose != Files || f.PrimaryID == "" || f.PrimaryID == f.ReplicaID ||
		!f.ValidBlobKey() || nextKey == "" || nextKey == blobKey(f) || !next.ValidBlobKey() {
		return ErrInvalid
	}
	ids := []string{f.PrimaryID}
	if f.ReplicaID != "" {
		ids = append(ids, f.ReplicaID)
		if !f.PrimaryReady && f.ReplicaReady {
			ids[0], ids[1] = ids[1], ids[0]
		}
	}

	// An interrupted attempt may have left the only good copy at the new
	// key. Check both destinations before falling back to the current key.
	var source *stagedFile
	var missing []string
	for _, id := range ids {
		body, bad, err := s.verifiedCopy(ctx, next, id)
		switch {
		case bad:
			missing = append(missing, id)
		case err != nil:
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		case source == nil:
			source = body
			defer source.Close()
		default:
			_ = body.Close()
		}
	}
	if len(missing) == 0 {
		return ctx.Err()
	}
	if source == nil {
		for _, id := range ids {
			if err := ctx.Err(); err != nil {
				return err
			}
			body, _, err := s.verifiedCopy(ctx, f, id)
			if err == nil {
				source = body
				defer source.Close()
				break
			}
		}
		if source == nil {
			for _, id := range ids {
				if source = s.renamedRecordCopy(ctx, f, id); source != nil {
					defer source.Close()
					break
				}
			}
		}
		if source == nil {
			return errors.Join(ErrUnavailable, ctx.Err())
		}
	}

	// A damaged or unconfirmed copy at this reserved UUID can only be
	// replaced from verified bytes. A successful PUT alone cannot publish it.
	var writes sync.WaitGroup
	var failures [2]error
	for i, id := range missing {
		writes.Go(func() {
			if err := s.put(ctx, id, nextKey, source.Name(), f.Size); err != nil {
				failures[i] = ErrUnavailable
				return
			}
			body, _, err := s.verifiedCopy(ctx, next, id)
			if err != nil {
				failures[i] = ErrUnavailable
				return
			}
			_ = body.Close()
		})
	}
	writes.Wait()
	if err := ctx.Err(); err != nil {
		return err
	}
	return errors.Join(failures[:]...)
}
