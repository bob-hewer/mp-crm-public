package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

const searchDocuments = recordNamespace + ".search_documents"

// Report whether an earlier installation already held the search projection.
func checkSearchDocuments(ctx context.Context, tx pgx.Tx, migrate bool) (bool, error) {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE
 attrelid=$1::regclass AND attname='record_search_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return false, err
	}
	if !installed {
		if !migrate {
			return false, migrationNeeded("record search")
		}
		_, err := tx.Exec(ctx, `CREATE TABLE `+searchDocuments+` (
 object_key text NOT NULL, field_key text NOT NULL,
 record_id uuid NOT NULL REFERENCES `+accountIdentities+`(id) ON DELETE CASCADE,
 content text NOT NULL, PRIMARY KEY(object_key, field_key, record_id));
 CREATE INDEX search_documents_record ON `+searchDocuments+`(record_id);
 ALTER TABLE `+accountRegistration+` ADD COLUMN record_search_store oid;
 UPDATE `+accountRegistration+` SET record_search_store='`+searchDocuments+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN record_search_store SET NOT NULL`)
		return false, err
	}
	var valid bool
	if err := tx.QueryRow(ctx, "SELECT coalesce(record_search_store=to_regclass($1)::oid,false) FROM "+accountRegistration+" WHERE singleton", searchDocuments).Scan(&valid); err != nil {
		return false, err
	}
	if !valid {
		return false, errors.New("record search store is missing or was replaced")
	}
	return true, nil
}

// Never index JSON serialization. Old or unsupported documents have the
// same visibility as in a record projection: no value until repaired.
func documentContent(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	value, err := jsonutil.ParseValue(raw)
	if err != nil {
		return ""
	}
	doc, err := document.Parse(value)
	if err != nil {
		return ""
	}
	return doc.Text()
}

type documentField struct{ object, field string }

func documentFields(c *metadata.Catalog) map[documentField]bool {
	fields := map[documentField]bool{}
	for object := range c.RecordObjects() {
		for _, key := range c.SearchFields(object) {
			if field, _, _ := c.RecordField(object, key); field.Type == "rich_text" {
				fields[documentField{object, key}] = true
			}
		}
	}
	return fields
}

const insertDocument = "INSERT INTO " + searchDocuments + "(object_key,field_key,record_id,content) VALUES($1,$2,$3,$4)"

// Publication holds the catalog lock throughout. Scan only newly selected
// columns, including trashed rows so restoration immediately works.
func prepareSearchDocuments(ctx context.Context, tx pgx.Tx, prior, catalog *metadata.Catalog) error {
	next := documentFields(catalog)
	var previous map[documentField]bool
	if prior == nil {
		if _, err := tx.Exec(ctx, "DELETE FROM "+searchDocuments); err != nil {
			return err
		}
	} else {
		previous = documentFields(prior)
		for key := range previous {
			if !next[key] {
				if _, err := tx.Exec(ctx, "DELETE FROM "+searchDocuments+" WHERE object_key=$1 AND field_key=$2", key.object, key.field); err != nil {
					return err
				}
			}
		}
	}
	for key := range next {
		if previous[key] {
			continue
		}
		const batchSize = 16
		column := attr(key.field)
		sql := "SELECT id::text," + column + " FROM " + objectTable(key.object) + " WHERE " + column + " IS NOT NULL AND id > $1 ORDER BY id LIMIT $2"
		after := "00000000-0000-0000-0000-000000000000"
		for {
			rows, err := tx.Query(ctx, sql, after, batchSize)
			if err != nil {
				return err
			}
			var raw []byte
			batch := new(pgx.Batch)
			tag, err := pgx.ForEachRow(rows, []any{&after, &raw}, func() error {
				if text := documentContent(raw); text != "" {
					batch.Queue(insertDocument, key.object, key.field, after, text)
				}
				return nil
			})
			if err != nil {
				return err
			}
			if batch.Len() > 0 {
				if err := tx.SendBatch(ctx, batch).Close(); err != nil {
					return err
				}
			}
			if tag.RowsAffected() < batchSize {
				break
			}
		}
	}
	return nil
}

// Use the final values captured for every writer, including nested saves
// and bulk imports. The search copy commits or rolls back with the row.
func (t *recordTx) updateSearchDocuments() error {
	batch := new(pgx.Batch)
	for _, change := range t.history {
		for _, field := range t.cat.SearchFields(change.Object) {
			raw, changed := change.After.Columns[field]
			if !changed || t.defs.Objects[change.Object].Fields[field].Type != "rich_text" {
				continue
			}
			if text := documentContent(raw); text == "" {
				batch.Queue("DELETE FROM "+searchDocuments+" WHERE object_key=$1 AND field_key=$2 AND record_id=$3", change.Object, field, change.ID)
			} else {
				batch.Queue(insertDocument+" ON CONFLICT(object_key,field_key,record_id) DO UPDATE SET content=excluded.content", change.Object, field, change.ID, text)
			}
		}
	}
	if batch.Len() == 0 {
		return nil
	}
	return t.SendBatch(t.ctx, batch).Close()
}
