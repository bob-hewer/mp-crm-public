package postgres

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const tagStore = recordNamespace + ".tag_catalog"

// A singleton provides one edit version across all objects. Register it like
// layouts, so a lost table can never silently reset the meaning of stored keys.
func reconcileTagCatalog(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='record_tag_catalog' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if _, err := tx.Exec(ctx, `CREATE TABLE `+tagStore+`(
 singleton boolean PRIMARY KEY CHECK(singleton), version bigint NOT NULL CHECK(version>=0),
 items jsonb NOT NULL CHECK(jsonb_typeof(items)='array'));
 INSERT INTO `+tagStore+` VALUES (true,0,'[]');
 ALTER TABLE `+accountRegistration+` ADD COLUMN record_tag_catalog oid;
 UPDATE `+accountRegistration+` SET record_tag_catalog='`+tagStore+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN record_tag_catalog SET NOT NULL`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(record_tag_catalog=pg_catalog.to_regclass($1)::oid,false)
 FROM `+accountRegistration+` WHERE singleton`, tagStore).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("record tag catalog was lost or replaced")
	}
	var version int64
	return tx.QueryRow(ctx, "SELECT version FROM "+tagStore+" WHERE singleton").Scan(&version)
}

func (t *recordTx) tagCatalog() (records.TagCatalog, error) {
	if t.tags != nil {
		return *t.tags, nil
	}
	var list records.TagCatalog
	if err := t.QueryRow(t.ctx, "SELECT version,items FROM "+tagStore+" WHERE singleton").Scan(&list.Version, &list.Items); err != nil {
		return records.TagCatalog{}, err
	}
	t.tags = &list
	return list, nil
}

func (t *recordTx) saveTags(before, after records.TagCatalog) error {
	if after.Version == before.Version {
		return nil
	}
	result, err := t.Exec(t.ctx, "UPDATE "+tagStore+" SET items=$1,version=version+1 WHERE singleton AND version=$2", after.Items, before.Version)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return records.ErrVersionConflict
	}
	after.Key = ""
	t.tags = &after
	return nil
}

func (r *RecordRepository) TagCatalog(ctx context.Context, p iam.Principal) (records.TagCatalog, error) {
	var result records.TagCatalog
	if p.KeyID != "" {
		return result, records.ErrForbidden
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		if _, err := t.readWithWriteScope(""); err != nil {
			return err
		}
		for object := range t.cat.RecordObjects() {
			key := t.cat.TagField(object)
			if key == "" || !t.cat.ObjectUse(object).Visible {
				continue
			}
			d, err := t.decision(object)
			if err != nil {
				return err
			}
			if t.cat.AllowsResource("admin", "metadata", "read", *t.membership) ||
				d.AllowsObject(object, "read") && d.Permits("read", metadata.AnyScope, key) && records.ReadableField(t.cat, p, object, key) {
				result, err = t.tagCatalog()
				return err
			}
		}
		return records.ErrForbidden
	})
	return result, err
}

func (r *RecordRepository) SaveTagCatalog(ctx context.Context, p iam.Principal, change records.TagCatalog) (records.TagCatalog, error) {
	var result records.TagCatalog
	if p.KeyID != "" {
		return result, records.ErrForbidden
	}
	err := r.runMutation(ctx, p, "", func(t *recordTx) error {
		if err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden); err != nil {
			return err
		}
		current, err := t.tagCatalog()
		if err != nil {
			return err
		}
		result, err = current.ReplaceTags(change)
		if err != nil {
			return err
		}
		return t.saveTags(current, result)
	})
	return result, err
}

func (r *RecordRepository) CreateTag(ctx context.Context, p iam.Principal, source records.QuerySource, label, locale string) (records.TagCatalog, error) {
	var result records.TagCatalog
	if p.KeyID != "" {
		return result, records.ErrForbidden
	}
	err := r.runMutation(ctx, p, source.Object, func(t *recordTx) error {
		object := source.Object
		key := t.cat.TagField(object)
		if key == "" || object == "User" || reservationObject(object) ||
			!records.ReadableField(t.cat, t.actor, object, key) {
			return records.ErrForbidden
		}
		graph, err := t.sourceGraph(&source)
		if err != nil {
			return err
		}
		root := graph.Root()
		mask, _, err := t.draftReadScope(graph, root)
		if err != nil {
			return err
		}
		if !t.decisions[object].Permits("read", mask, key) || !records.WritableField(t.cat, t.actor, object, key, root.IsDraft()) {
			return records.ErrForbidden
		}
		if err := t.checkGraphFields(graph, root, []string{key}); err != nil {
			return err
		}
		current, err := t.tagCatalog()
		if err != nil {
			return err
		}
		result, err = current.WithTag(label, locale)
		if err != nil {
			return err
		}
		return t.saveTags(current, result)
	})
	return result, err
}
