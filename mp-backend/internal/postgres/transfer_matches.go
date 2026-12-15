package postgres

import (
	"context"
	"errors"
	"reflect"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

// ImportMatches reviews all source identities in one snapshot, including
// records the importer might resolve by linking to an existing target.
func (r *RecordRepository) ImportMatches(ctx context.Context, p access.Principal, base string, rows []records.Node) (map[string][]records.DuplicateMatch, error) {
	var matches map[string][]records.DuplicateMatch
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		var err error
		matches, err = t.importMatches(rows)
		return err
	})
	if err != nil {
		return nil, err
	}
	return matches, nil
}

func (t *recordTx) checkImportMatches(check *records.ImportCheck) error {
	if check == nil {
		return nil
	}
	current, err := t.importMatches(check.Rows)
	if err != nil {
		return err
	}
	// The matcher orders reasons and identities deterministically. Compare
	// the entire result, including row versions and newly appeared hints.
	if (len(current) != 0 || len(check.Matches) != 0) && !reflect.DeepEqual(current, check.Matches) {
		return records.ErrConflict
	}
	return nil
}

func (t *recordTx) importMatches(rows []records.Node) (map[string][]records.DuplicateMatch, error) {
	if len(rows) > records.MaxRequestRecords {
		return nil, records.ErrInvalid
	}
	matches := map[string][]records.DuplicateMatch{}
	if len(rows) == 0 {
		return matches, nil
	}
	objects := make(map[string]string, len(rows))
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		if !records.ValidID(row.ID) || !metadata.ValidObjectKey(row.Object) || objects[row.ID] != "" {
			return nil, records.ErrInvalid
		}
		ids = append(ids, row.ID)
		objects[row.ID] = row.Object
	}
	// A UUID belongs to one identity for its lifetime, even in the trash.
	// Do not return an inaccessible identity or a different object's type.
	occupied, err := t.Query(t.ctx, `SELECT i.id::text, i.object_key, coalesce(l.version,0)
 FROM `+accountIdentities+` i LEFT JOIN `+lifecycle+` l ON l.id=i.id AND l.deleted_at IS NULL
 WHERE i.id=ANY($1::text[]::uuid[])`, ids)
	if err != nil {
		return nil, err
	}
	byObject := map[string][]string{}
	var id, object string
	var version int64
	_, err = pgx.ForEachRow(occupied, []any{&id, &object, &version}, func() error {
		if version < 1 || objects[id] != object || !schema.HasTrashMarker(object) {
			return records.ErrConflict
		}
		byObject[object] = append(byObject[object], id)
		matches[id] = []records.DuplicateMatch{{ID: id, Version: version, Fields: []string{}, Unique: true}}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for object, group := range byObject {
		if err := t.checkReadableTargets(object, group); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				return nil, records.ErrConflict
			}
			return nil, err
		}
	}
	for _, row := range rows {
		// New objects have no existing candidates. For an additive schema
		// change only the previously published fields can identify a match.
		if !t.cat.HasRecordObject(row.Object) {
			continue
		}
		input := row.Values
		row.Values = make(map[string]any, len(input))
		for attr, value := range input {
			if _, ok := t.cat.RecordInputField(row.Object, attr); ok {
				row.Values[attr] = value
			}
		}
		values, err := t.importMatchValues(row)
		if err != nil {
			return nil, err
		}
		if len(values) == 0 {
			continue
		}
		hits, err := t.duplicateMatches(row.Object, values, "", false)
		if err != nil {
			return nil, err
		}
		if len(hits) > 0 {
			matches[row.ID] = limitDuplicateRoots(append(matches[row.ID], hits...))
		}
	}
	return matches, nil
}

// Both database and package matches need the values a create would write.
// Use the graph writer's permission and assignment rules, including explicit
// nulls. Keep the submitted values intact for the transaction's fresh check.
func (t *recordTx) importMatchValues(row records.Node) (map[string]any, error) {
	if len(t.defaults[row.Object]) == 0 {
		return row.Values, t.defaultError
	}
	graph, err := importGraph(t.cat, []records.Node{row})
	if err != nil {
		return nil, err
	}
	if _, err := t.applyDefaults(graph); err != nil {
		return nil, err
	}
	return graph.Root().Assignments(), nil
}
