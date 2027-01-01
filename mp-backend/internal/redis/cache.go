package redis

import (
	"context"
	"slices"
)

// CacheClearResult counts keys actually unlinked, including completed batches
// if an operator cancels the command. A retry can safely finish the sweep.
type CacheClearResult struct {
	Catalogs    int64 `json:"catalogs"`
	Sessions    int64 `json:"sessions"`
	Preferences int64 `json:"preferences"`
}

// ClearCache requires the caller to quiesce application writers first.
// Only PostgreSQL-backed cache families belong here. Drafts and their command
// receipts are authoritative in Redis and share the same Redis database.
func (s *Service) ClearCache(ctx context.Context, namespace string) (CacheClearResult, error) {
	var result CacheClearResult
	if s == nil || s.sessionClient == nil || namespace == "" {
		return result, ErrUnavailable
	}
	var err error
	result.Sessions, err = s.clearPrefix(ctx, sessionCachePrefix(namespace))
	if err == nil {
		result.Preferences, err = s.clearPrefix(ctx, preferenceCachePrefix(namespace))
	}
	if err == nil {
		result.Catalogs, err = s.clearPrefix(ctx, catalogCachePrefix(namespace))
	}
	if err != nil {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		return result, ErrUnavailable
	}
	return result, nil
}

func (s *Service) clearPrefix(ctx context.Context, prefix string) (int64, error) {
	const batch = 256
	var cursor uint64
	var count int64
	for {
		// All prefix constructors escape Redis glob metacharacters. A page
		// may be empty even when there are more matching keys to visit.
		keys, next, err := s.sessionClient.Scan(ctx, cursor, prefix+"*", batch).Result()
		if err != nil {
			return count, err
		}
		// COUNT is a hint, so bound the size of each UNLINK independently.
		for chunk := range slices.Chunk(keys, batch) {
			n, err := s.sessionClient.Unlink(ctx, chunk...).Result()
			if err != nil {
				return count, err
			}
			count += n
		}
		if next == 0 {
			return count, nil
		}
		cursor = next
	}
}
