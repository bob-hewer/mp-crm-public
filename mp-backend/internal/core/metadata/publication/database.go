package publication

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"maps"
	"slices"

	"mpcrm/internal/core/metadata"
)

// Pin both source layers at the same SQL generation. A distribution change
// only enters through migration, never midway through an administrator edit.
func (s *Service) readDatabase(ctx context.Context, upgrade bool) (metadata.Layers, error) {
	l, err := s.db.Layers(ctx)
	if err != nil {
		return l, err
	}
	if !upgrade && l.Factory == nil {
		first, err := s.instance.NeedsInstall()
		if err != nil {
			return l, err
		}
		if !first && l.Digest == "" {
			return l, errMissingInstallation
		}
		return l, fmt.Errorf("%w: install PostgreSQL metadata", ErrMigrationRequired)
	}
	if s.distribution == nil {
		packaged, err := metadata.CollectFactory(s.factory)
		if err != nil {
			return l, err
		}
		for name, raw := range packaged {
			doc, format, rev, err := metadata.DecodeSourceFile(name, raw)
			if err != nil {
				return l, fmt.Errorf("%s: %w", name, err)
			}
			packaged[name], err = metadata.CanonicalDocument(doc, format, int(rev))
			if err != nil {
				return l, err
			}
		}
		s.distribution = packaged
	}
	if upgrade {
		s.factory = s.distribution
	} else {
		if l.Factory.Fingerprint() != s.distribution.Fingerprint() {
			return l, fmt.Errorf("%w: factory metadata changed", ErrMigrationRequired)
		}
		s.factory = l.Factory
	}
	return l, nil
}

func (s *Service) databaseSources(ctx context.Context, l metadata.Layers) (sources, error) {
	src := sources{compiler: s.compiler, factory: s.factory, instance: s.instance, database: true}
	src.prior, src.accepted, src.generation = l.Custom, l.Digest, l.Generation
	src.compiledHash, src.retirement = l.CompiledHash, l.Legacy
	src.overlay = map[string][]byte{}
	var err error
	if s.db.RoleKeys != nil {
		if src.roles, err = s.db.RoleKeys(ctx); err != nil {
			return src, err
		}
	}
	if l.Factory != nil {
		src.sameRelease = l.Factory.Fingerprint() == s.factory.(metadata.Documents).Fingerprint()
		src.observed = src.prior
		return src, nil
	}
	src.legacy = true
	src.observed, err = readSources(src.instance, metadata.CollectInstanceFiles)
	if err != nil {
		return src, err
	}
	for _, file := range slices.Sorted(maps.Keys(src.prior)) {
		if _, ok := src.observed[file]; !ok {
			return src, fmt.Errorf("missing accepted metadata source %s", file)
		}
	}
	return src, nil
}

func (src sources) acceptedCatalog(c *metadata.Catalog, files map[string][]byte) *metadata.Catalog {
	if !src.database {
		return c.WithSourceFiles(files)
	}
	layers := metadata.Layers{Digest: c.Digest(), Generation: src.generation, Legacy: src.retirement, CompiledHash: src.compiledHash, Factory: src.factory.(metadata.Documents), Custom: files}
	if src.legacy {
		layers.Legacy = map[string]string{}
		for file, raw := range src.observed {
			layers.Legacy[file] = fmt.Sprintf("%x", sha256.Sum256(raw))
		}
	}
	return c.WithLayers(layers)
}

func readCandidate[T any](src sources, read func(fs.FS) (T, error)) (T, error) {
	if src.database {
		return read(metadata.Documents(src.observed))
	}
	return readSources(src.instance, read)
}

func (s *Service) recoverFiles(digest string) error {
	if s.db.Layers != nil {
		return nil
	}
	return s.instance.Recover(digest)
}

func (s *Service) initializeDatabase(ctx context.Context, upgrade bool) (sources, error) {
	layers, err := s.readDatabase(ctx, upgrade)
	if err != nil {
		return sources{}, err
	}
	if layers.Factory == nil {
		if err := s.recoverPending(ctx); err != nil {
			return sources{}, err
		}
		if err := s.instance.PrepareSources(); err != nil {
			return sources{}, err
		}
	}
	return s.databaseSources(ctx, layers)
}

func (s *Service) readStartup(ctx context.Context, upgrade bool) (sources, error) {
	if s.db.Layers != nil {
		return s.initializeDatabase(ctx, upgrade)
	}
	if upgrade {
		if err := s.recoverPending(ctx); err != nil {
			return sources{}, err
		}
		if err := s.instance.PrepareSources(); err != nil {
			return sources{}, fmt.Errorf("prepare instance metadata sources: %w", err)
		}
	}
	return s.sources(ctx)
}
