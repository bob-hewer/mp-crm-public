package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

const revisionTable = "mpcrm_metadata.catalog_revision"

// The migration executor already owns the exclusive publication lock. Replace
// the rows in its transaction so MVCC readers retain the previous whole model.
func replaceCatalog(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	l := c.Layers()
	var rows catalogRows
	if err := rows.bind(c); err != nil {
		return err
	}
	factory, err := rows.layer(true, l.Factory)
	if err != nil {
		return err
	}
	custom, err := rows.layer(false, l.Custom)
	if err != nil {
		return err
	}
	compiled, err := c.CompiledBytes()
	if err != nil {
		return err
	}
	fh, ch, compiledHash := factory.Fingerprint(), custom.Fingerprint(), fmt.Sprintf("%x", sha256.Sum256(compiled))
	if l.Generation == "" {
		if _, err := tx.Exec(ctx, catalogSchema+catalogReferences); err != nil {
			return fmt.Errorf("initialize catalog: %w", err)
		}
		for file, hash := range l.Legacy {
			if _, err := tx.Exec(ctx, "INSERT INTO mpcrm_metadata.legacy_sources VALUES($1,$2)", file, hash); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, "DROP TABLE IF EXISTS "+catalogSources); err != nil {
			return err
		}
	} else {
		// Repeated migrations and equivalent administrative writes retain their
		// generation. The caller still verifies schema, identity and authority.
		var unchanged, indexed bool
		var previous string
		if err := tx.QueryRow(ctx, "SELECT digest,to_regclass('mpcrm_metadata.property_references') IS NOT NULL,digest=$2 AND factory_hash=$3 AND custom_hash=$4 AND compiled_hash=$5 FROM "+revisionTable+" WHERE singleton AND generation=$1", l.Generation, c.Digest(), fh, ch, compiledHash).Scan(&previous, &indexed, &unchanged); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return metadata.ErrRevisionConflict
			}
			return err
		}
		if !indexed {
			// Upgrade a pre-reference catalog only after verifying its original
			// receipt. Publication rebuilds every binding in this transaction.
			if _, err := readLayers(ctx, tx, previous); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, catalogReferences); err != nil {
				return err
			}
		}
		if unchanged && indexed {
			_, err = readLayers(ctx, tx, c.Digest())
			return err
		}
		tag, err := tx.Exec(ctx, "DELETE FROM "+revisionTable+" WHERE singleton AND generation=$1", l.Generation)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return metadata.ErrRevisionConflict
		}
		if _, err := tx.Exec(ctx, `DELETE FROM mpcrm_metadata.properties; DELETE FROM mpcrm_metadata.definitions;
 DELETE FROM mpcrm_metadata.index_members; DELETE FROM mpcrm_metadata.relations; DELETE FROM mpcrm_metadata.entities`); err != nil {
			return err
		}
	}
	if err := rows.insert(ctx, tx); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "INSERT INTO "+revisionTable+" SELECT true,$1,gen_random_uuid(),$2,$3,$4,fingerprint FROM mpcrm_metadata.binding_receipt", c.Digest(), fh, ch, compiledHash); err != nil {
		return err
	}
	// The candidate owns a private layer until commit. Attach the verified
	// generation to this candidate before the publisher can activate it.
	accepted, err := readLayers(ctx, tx, c.Digest())
	if err == nil {
		*l = accepted
	}
	return err
}

func readLayers(ctx context.Context, tx pgx.Tx, digest string) (metadata.Layers, error) {
	l := metadata.Layers{Digest: digest, Factory: metadata.Documents{}, Custom: metadata.Documents{}, Legacy: map[string]string{}}
	var fh, ch string
	var indexed bool
	if err := tx.QueryRow(ctx, "SELECT generation::text,factory_hash,custom_hash,compiled_hash,to_regclass('mpcrm_metadata.property_references') IS NOT NULL FROM "+revisionTable+" WHERE singleton AND digest=$1 AND binding_hash=(SELECT fingerprint FROM mpcrm_metadata.binding_receipt)", digest).Scan(&l.Generation, &fh, &ch, &l.CompiledHash, &indexed); err != nil {
		return l, fmt.Errorf("metadata publication binding: %w", err)
	}
	structured := "p.structured"
	if indexed {
		structured = `CASE WHEN p.section='acl/objects' AND p.path[cardinality(p.path)]='fields' AND p.structured='[]'::jsonb
		 THEN coalesce((SELECT jsonb_agg(f.key ORDER BY r.position)
		 FROM mpcrm_metadata.property_references r JOIN mpcrm_metadata.entities f ON f.id=r.field_id
		 WHERE (r.factory,r.section,r.entity_id,r.path)=(p.factory,p.section,p.entity_id,p.path)), '[]'::jsonb)
		 ELSE p.structured END`
	}
	rows, err := tx.Query(ctx, `SELECT d.factory,d.section,CASE WHEN e.kind='catalog' THEN e.id::text ELSE e.key END,d.format,d.revision,p.path,p.flag,p.label,`+structured+`
 FROM mpcrm_metadata.definitions d JOIN mpcrm_metadata.entities e ON e.id=d.entity_id
 LEFT JOIN mpcrm_metadata.properties p USING(factory,section,entity_id)
 ORDER BY d.factory,d.section,d.entity_id`)
	if err != nil {
		return l, err
	}
	defer rows.Close()
	type header struct {
		factory          bool
		section, key     string
		format, revision int
	}
	var prev header
	var doc map[string]any
	finish := func() error {
		if doc == nil {
			return nil
		}
		layer := l.Custom
		if prev.factory {
			layer = l.Factory
		}
		raw, err := metadata.CanonicalDocument(doc, prev.format, prev.revision)
		if err != nil {
			return err
		}
		layer[prev.section+"/"+prev.key+".json"] = raw
		return nil
	}
	for rows.Next() {
		var h header
		var parts []string
		var flag *bool
		var label *string
		var data []byte
		if err := rows.Scan(&h.factory, &h.section, &h.key, &h.format, &h.revision, &parts, &flag, &label, &data); err != nil {
			return l, err
		}
		if h != prev {
			if err := finish(); err != nil {
				return l, err
			}
			doc = map[string]any{}
			prev = h
		}
		if len(parts) == 0 {
			continue
		}
		dst := doc
		for _, part := range parts[:len(parts)-1] {
			if _, ok := dst[part]; !ok {
				dst[part] = map[string]any{}
			}
			child, ok := dst[part].(map[string]any)
			if !ok {
				return l, fmt.Errorf("%s/%s: conflicting metadata properties", h.section, h.key)
			}
			dst = child
		}
		last := parts[len(parts)-1]
		switch {
		case flag != nil:
			dst[last] = *flag
		case label != nil:
			dst[last] = *label
		default:
			value, err := jsonutil.ParseValue(data)
			if err != nil {
				return l, err
			}
			dst[last] = value
		}
	}
	if err := rows.Err(); err != nil {
		return l, err
	}
	if err := finish(); err != nil {
		return l, err
	}
	if l.Factory.Fingerprint() != fh || l.Custom.Fingerprint() != ch {
		return l, errors.New("metadata layer checksum mismatch")
	}
	rows, err = tx.Query(ctx, "SELECT name,checksum FROM mpcrm_metadata.legacy_sources")
	if err != nil {
		return l, err
	}
	var name, checksum string
	_, err = pgx.ForEachRow(rows, []any{&name, &checksum}, func() error { l.Legacy[name] = checksum; return nil })
	return l, err
}

// CatalogLayers binds all metadata reads to a single committed revision.
func (s *Service) CatalogLayers(ctx context.Context) (metadata.Layers, error) {
	var l metadata.Layers
	err := pgx.BeginTxFunc(ctx, s.sessionPool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var published, installed, old bool
		if err := tx.QueryRow(ctx, `SELECT to_regclass('mpcrm_data.publication_state') IS NOT NULL,to_regclass($1) IS NOT NULL,to_regclass($2) IS NOT NULL`, revisionTable, catalogSources).Scan(&published, &installed, &old); err != nil {
			return err
		}
		if !published {
			if installed || old {
				return errors.New("metadata exists without an accepted CRM schema")
			}
			return nil
		}
		if err := tx.QueryRow(ctx, "SELECT digest FROM mpcrm_data.publication_state WHERE singleton").Scan(&l.Digest); err != nil {
			return err
		}
		if installed {
			var err error
			l, err = readLayers(ctx, tx, l.Digest)
			return err
		}
		var damaged bool
		if err := tx.QueryRow(ctx, "SELECT to_regclass('mpcrm_metadata.entities') IS NOT NULL").Scan(&damaged); err != nil {
			return err
		}
		if damaged {
			return errors.New("missing PostgreSQL metadata revision")
		}
		if old {
			if err := tx.QueryRow(ctx, "SELECT files FROM "+catalogSources+" WHERE singleton AND digest=$1", l.Digest).Scan(&l.Custom); err != nil {
				return fmt.Errorf("legacy metadata publication binding: %w", err)
			}
		}
		return nil
	})
	return l, err
}

// FinishCatalogMigration is called only after the application has reopened
// the committed generation and verified every service store without DDL.
// Missing files are expected after a crash between unlink and SQL commit.
func (s *Service) FinishCatalogMigration(ctx context.Context, generation string, retire func(map[string]string) error) error {
	return pgx.BeginFunc(ctx, s.sessionPool, func(tx pgx.Tx) error {
		var digest string
		if err := tx.QueryRow(ctx, "SELECT digest FROM "+revisionTable+" WHERE singleton AND generation=$1 FOR UPDATE", generation).Scan(&digest); err != nil {
			return err
		}
		l, err := readLayers(ctx, tx, digest)
		if err != nil {
			return err
		}
		if err := retire(l.Legacy); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "DELETE FROM mpcrm_metadata.legacy_sources")
		return err
	})
}
