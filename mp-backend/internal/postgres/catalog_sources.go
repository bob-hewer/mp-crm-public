package postgres

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
)

const catalogSources = "mpcrm_metadata.accepted_sources"

// The publication transaction owns both writes. The digest here only ties the
// source bytes to the accepted catalog. publication_state remains authoritative.
func storeCatalogSources(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	// Publication need not write a record. Wake readers only after the new
	// catalog and its policy have committed together.
	if _, err := tx.Exec(ctx, "NOTIFY mpcrm_collaboration_changes"); err != nil {
		return err
	}
	if c.Layers() != nil {
		return replaceCatalog(ctx, tx, c)
	}
	var exists bool
	if err := tx.QueryRow(ctx, "SELECT pg_catalog.to_regclass($1) IS NOT NULL", catalogSources).Scan(&exists); err != nil {
		return err
	}
	files := c.SourceFiles()
	if files == nil {
		// Lower-level schema publishers can supply a catalog without its inputs.
		// Never carry an older snapshot over to a different publication.
		if exists {
			_, err := tx.Exec(ctx, "DELETE FROM "+catalogSources+" WHERE digest <> $1", c.Digest())
			return err
		}
		return nil
	}
	if !exists {
		if _, err := tx.Exec(ctx, "CREATE SCHEMA IF NOT EXISTS mpcrm_metadata; CREATE TABLE "+catalogSources+
			" (singleton boolean PRIMARY KEY CHECK (singleton), digest text NOT NULL, files jsonb NOT NULL)"); err != nil {
			return err
		}
	}
	// The JSON values encode the exact bytes, retaining document key order.
	data, err := json.Marshal(files)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "INSERT INTO "+catalogSources+" AS accepted (singleton,digest,files) VALUES (true,$1,$2::jsonb) "+
		"ON CONFLICT(singleton) DO UPDATE SET digest=EXCLUDED.digest,files=EXCLUDED.files "+
		"WHERE (accepted.digest,accepted.files) IS DISTINCT FROM (EXCLUDED.digest,EXCLUDED.files)", c.Digest(), data)
	return err
}

// CatalogSourceFiles reads both sides of the binding in a single snapshot.
// A nil map means no verified recovery source is available, including on an
// older installation. A non-nil empty map is a published factory-only instance.
func (s *Service) CatalogSourceFiles(ctx context.Context) (string, map[string][]byte, error) {
	var digest string
	var files map[string][]byte
	err := pgx.BeginTxFunc(ctx, s.sessionPool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var modern bool
		if err := tx.QueryRow(ctx, "SELECT to_regclass($1) IS NOT NULL", revisionTable).Scan(&modern); err != nil {
			return err
		}
		if modern {
			if err := tx.QueryRow(ctx, "SELECT digest FROM mpcrm_data.publication_state WHERE singleton").Scan(&digest); err != nil {
				return err
			}
			l, err := readLayers(ctx, tx, digest)
			files = l.Custom
			return err
		}
		var published, cached bool
		if err := tx.QueryRow(ctx, "SELECT pg_catalog.to_regclass('mpcrm_data.publication_state') IS NOT NULL, pg_catalog.to_regclass($1) IS NOT NULL", catalogSources).Scan(&published, &cached); err != nil {
			return err
		}
		if !published {
			return nil
		}
		if !cached {
			return tx.QueryRow(ctx, "SELECT digest FROM mpcrm_data.publication_state WHERE singleton").Scan(&digest)
		}
		var raw []byte
		if err := tx.QueryRow(ctx, "SELECT p.digest,s.files FROM mpcrm_data.publication_state p LEFT JOIN "+catalogSources+
			" s ON s.singleton AND s.digest=p.digest WHERE p.singleton").Scan(&digest, &raw); err != nil {
			return err
		}
		if raw == nil {
			return nil
		}
		return json.Unmarshal(raw, &files)
	})
	if err != nil {
		return "", nil, err
	}
	return digest, files, nil
}
