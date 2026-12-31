package publication

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"time"

	"mpcrm/internal/core/metadata"
)

// CatalogCache never selects the active revision. PostgreSQL supplies the
// accepted digest, compiled checksum and role identities on every startup.
type CatalogCache interface {
	Load(ctx context.Context, revision, hash string) ([]byte, error)
	Store(ctx context.Context, revision, hash string, raw []byte) error
}

func (s *Service) UseCache(cache CatalogCache) { s.cache = cache }

func (s *Service) cachedCatalog(ctx context.Context, src sources) *metadata.Catalog {
	if s.cache == nil || src.compiledHash == "" {
		return nil
	}
	lookup, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	raw, err := s.cache.Load(lookup, src.accepted, src.compiledHash)
	if err != nil || len(raw) == 0 {
		return nil
	}
	return s.compiler.LoadCompiled(raw, src.accepted, src.compiledHash, src.roles)
}

func (s *Service) activate(c *metadata.Catalog) {
	s.installLocal(c)
	if c == nil || s.cache == nil || c.Layers() == nil {
		return
	}
	// A publication is already durable. Bound the optional cache write even
	// if the initiating request ended while waiting for the commit.
	raw, err := c.CompiledBytes()
	if err != nil {
		return
	}
	sum := sha256.Sum256(raw)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_ = s.cache.Store(ctx, c.Digest(), hex.EncodeToString(sum[:]), raw)
}
