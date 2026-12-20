package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/iam"
)

const layouts = recordNamespace + ".layouts"

func reconcileLayouts(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='record_layout_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+layouts+`(
 object_key text NOT NULL, layout_key text NOT NULL, version bigint GENERATED ALWAYS AS IDENTITY,
 fields text[] NOT NULL, content json NOT NULL CHECK(octet_length(content::text)<=1048576),
 PRIMARY KEY(object_key,layout_key));
 ALTER TABLE `+accountRegistration+` ADD COLUMN record_layout_store oid;
 UPDATE `+accountRegistration+` SET record_layout_store='`+layouts+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN record_layout_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, "SELECT coalesce(record_layout_store=pg_catalog.to_regclass($1)::oid,false) FROM "+accountRegistration+" WHERE singleton", layouts).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("record layout storage was lost or replaced")
	}
	return nil
}

// The digest includes the live grants as well as the publication. Never
// acknowledge a browser cache hit on the basis of the catalog revision alone.
func (t *recordTx) editorTag(object, key string, fields, relatedFields []string) string {
	raw, _ := json.Marshal([]any{"editor-v4", t.cat.Digest(), object, key, fields, relatedFields, t.actor.SubjectID, t.membership})
	return fmt.Sprintf(`"%x-`, sha256.Sum256(raw))
}

func (r *RecordRepository) EditorPage(ctx context.Context, p iam.Principal, object, key string, fields []string, etag string, relatedFields ...string) (records.EditorPage, error) {
	var page records.EditorPage
	if p.KeyID != "" {
		return page, records.ErrForbidden
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		write, err := t.readWithWriteScope(object)
		if err != nil {
			return err
		}
		if object == "Task" {
			target := tasks.LayoutTarget(key)
			if target.ID != "" {
				err = t.readableTarget(target)
			} else if target.Object != "" {
				err = t.allow(target.Object, "read")
			}
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, pgx.ErrNoRows) {
				return records.ErrNotFound
			}
			if err != nil {
				return err
			}
		}
		prefix := t.editorTag(object, key, fields, relatedFields)
		scopes, err := t.visibleTaskFieldScopes(object)
		if err != nil {
			return err
		}
		if len(scopes) != 0 {
			// Private list membership can change independently of the catalog.
			raw, _ := json.Marshal(scopes)
			prefix += fmt.Sprintf("%x-", sha256.Sum256(raw))
		}
		observe := false
		if write {
			processes, err := t.viewWorkflows(object)
			if err != nil {
				return err
			}
			observe = len(processes) > 0
			if observe {
				prefix += "observe-"
			}
		}
		if name := t.cat.TagField(object); name != "" && (fields == nil || key != "" || slices.Contains(fields, name)) {
			list, err := t.tagCatalog()
			if err != nil {
				return err
			}
			prefix += strconv.FormatInt(list.Version, 10) + "-"
		}
		var version int64
		if key != "" {
			var known int64
			if strings.HasPrefix(etag, prefix) && strings.HasSuffix(etag, `"`) {
				n, err := strconv.ParseInt(strings.TrimSuffix(strings.TrimPrefix(etag, prefix), `"`), 10, 64)
				if err == nil && n > 0 && etag == prefix+strconv.FormatInt(n, 10)+`"` {
					known = n
				}
			}
			l := records.Layout{Revision: t.cat.Digest()}
			// Avoid fetching a large TOAST value for an unchanged layout.
			err = t.QueryRow(ctx, "SELECT version,CASE WHEN version<>$3 THEN fields END,CASE WHEN version<>$3 THEN content END FROM "+layouts+" WHERE object_key=$1 AND layout_key=$2", object, key, known).Scan(&l.Version, &l.Fields, &l.Content)
			if err != nil {
				return err
			}
			page.Layout = &l
			fields = l.Fields
			version = l.Version
		}
		page.ETag = prefix + strconv.FormatInt(version, 10) + `"`
		if page.ETag == etag {
			page.Unchanged = true
			return nil
		}
		page.Schema, err = t.projectSchema(object, write, fields)
		if err != nil {
			return err
		}
		attachTaskFieldScopes(&page.Schema, scopes)
		page.Schema.ObserveView = observe
		if err := t.describeRelated(&page.Schema, relatedFields); err != nil {
			return err
		}
		// The content is opaque. Never ship fragments of a shared layout whose
		// declared inputs have become inaccessible.
		if key != "" && slices.ContainsFunc(fields, func(k string) bool { _, ok := page.Schema.Fields[k]; return !ok }) {
			return records.ErrNotFound
		}
		return nil
	})
	if err != nil {
		return records.EditorPage{}, err
	}
	return page, nil
}
func (t *recordTx) editLayout(object string) error {
	if t.actor.KeyID != "" {
		return records.ErrForbidden
	}
	if err := t.allow(object, "read"); err != nil {
		return err
	}
	if !t.decisions[object].Admin {
		return records.ErrForbidden
	}
	return nil
}
func (r *RecordRepository) PutLayout(ctx context.Context, p iam.Principal, object, key string, input records.Layout) (records.Layout, error) {
	if input.Version < 0 || len(input.Content) == 0 || len(input.Content) > 1<<20 || !json.Valid(input.Content) || len(input.Fields) > 1000 || input.Fields == nil {
		return records.Layout{}, records.ErrInvalid
	}
	var version int64
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.editLayout(object); err != nil {
			return err
		}
		if input.Revision != t.cat.Digest() {
			return records.ErrConflict
		}
		seen := map[string]bool{}
		for _, field := range input.Fields {
			if seen[field] || !records.ReadableField(t.cat, p, object, field) {
				return records.ErrInvalid
			}
			seen[field] = true
		}
		var err error
		if input.Version == 0 {
			err = t.QueryRow(ctx, "INSERT INTO "+layouts+" (object_key,layout_key,fields,content) SELECT $1,$2,$3,$4 WHERE (SELECT count(*) FROM "+layouts+" WHERE object_key=$1)<$5 ON CONFLICT DO NOTHING RETURNING version", object, key, input.Fields, input.Content, records.MaxViewsPerScope).Scan(&version)
		} else {
			err = t.QueryRow(ctx, "UPDATE "+layouts+" SET fields=$3,content=$4,version=DEFAULT WHERE object_key=$1 AND layout_key=$2 AND version=$5 RETURNING version", object, key, input.Fields, input.Content, input.Version).Scan(&version)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrConflict
		}
		if err != nil {
			return err
		}
		return t.advancePresentation("live.layout", "")
	})
	if err != nil {
		return records.Layout{}, err
	}
	input.Version = version
	return input, nil
}

func (r *RecordRepository) DeleteLayout(ctx context.Context, p iam.Principal, object, key string, version int64) error {
	return r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.editLayout(object); err != nil {
			return err
		}
		tag, err := t.Exec(ctx, "DELETE FROM "+layouts+" WHERE object_key=$1 AND layout_key=$2 AND version=$3", object, key, version)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return records.ErrConflict
		}
		return t.advancePresentation("live.layout", "")
	})
}

func verifyLayoutFields(ctx context.Context, tx pgx.Tx, blocked map[string]map[string]bool) error {
	for object, fields := range blocked {
		var used bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+layouts+" WHERE object_key=$1 AND ($2 OR fields && $3::text[]))", object, fields[""], sortedKeys(fields)).Scan(&used); err != nil {
			return err
		}
		if used {
			return metadata.InvalidSetting("archive_dependency", nil, fmt.Errorf("%w: archive referenced by layout", metadata.ErrInvalidChange))
		}
	}
	return nil
}
