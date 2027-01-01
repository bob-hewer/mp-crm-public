package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Check both personal and shared views under the catalog publication lock.
// A view can use a field of a different object via a filter projection.
// Inspect paths without evaluating any user's ACL or disclosing their view.
func verifyArchiveViews(ctx context.Context, tx pgx.Tx, previous, current *metadata.Catalog, purge *metadata.PurgeTarget) error {
	paths := previous
	if paths == nil {
		paths = current
	}
	blocked := make(map[string]map[string]bool)
	add := func(object, key string) {
		if blocked[object] == nil {
			blocked[object] = map[string]bool{}
		}
		blocked[object][key] = true
	}
	if purge != nil {
		add(purge.Object, purge.Field)
	}
	for object, o := range current.Definitions().Objects {
		// Deleting from the archive must repeat the dependency checks.
		if o.Inactive() && (previous == nil || previous.HasRecordObject(object) || o.Deleted() && !previous.ObjectDeleted(object)) {
			add(object, "")
		}
		for key, f := range o.Fields {
			if !f.Inactive() {
				continue
			}
			if previous != nil {
				if old, _, ok := previous.RecordField(object, key); ok && old.Inactive() {
					continue
				}
			}
			add(object, key)
		}
	}
	if len(blocked) == 0 {
		return nil
	}
	for object, keys := range blocked {
		for _, a := range paths.Attributes(object) {
			if keys[a.Field] {
				keys[a.Key] = true
			}
		}
		if keys["parent"] {
			keys["parentType"], keys["parentTypes"] = true, true
		}
	}
	var uses archivePaths = func(object, path string) (string, string, bool) {
		// Walk the old binding even when the current policy hides the path.
		for segment := range strings.SplitSeq(path, ".") {
			key, target, typed := strings.Cut(segment, ":")
			if blocked[object][""] || blocked[object][key] {
				return object, key, true
			}
			if !typed {
				b, _ := paths.RelationBinding(object, key)
				target = b.TargetObject
			}
			object = target
		}
		return "", "", false
	}
	rows, err := tx.Query(ctx, "SELECT id::text,object_key,spec FROM "+savedViews+" ORDER BY id")
	if err != nil {
		return err
	}
	var id, object string
	var spec records.ViewSpec
	var issues []error
	updates := &pgx.Batch{}
	_, err = pgx.ForEachRow(rows, []any{&id, &object, &spec}, func() error {
		// Report only public titles. A personal view can be located by its
		// identifier without exposing the owner's filter or private title.
		name := id
		if spec.Scope == records.SharedView {
			name = spec.Name
		}
		location := object + " · " + name
		for _, order := range spec.Sort {
			if err := uses.dependency(object, order.Field, "sort", location); err != nil {
				issues = append(issues, err)
			}
		}
		if len(spec.Filter) != 0 {
			if err := uses.filter(object, location, spec.Filter); err != nil {
				issues = append(issues, err)
			}
		}
		size := len(spec.Columns)
		spec.Columns = slices.DeleteFunc(spec.Columns, func(c records.ViewColumn) bool { _, _, hit := uses(object, c.Field); return hit })
		if len(spec.Columns) != size {
			raw, err := json.Marshal(spec)
			if err != nil {
				return err
			}
			updates.Queue("UPDATE "+savedViews+" SET spec=$2,version=version+1 WHERE id=$1", id, raw)
		}
		spec = records.ViewSpec{}
		return nil
	})
	if err != nil {
		return err
	}
	if err := checkWorkflowDependencies(ctx, tx, uses); err != nil {
		issues = append(issues, err)
	}
	if len(issues) > 0 {
		return errors.Join(issues...)
	}
	if err := cleanLayoutFields(ctx, tx, updates, uses); err != nil {
		return err
	}
	if updates.Len() == 0 {
		return nil
	}
	return tx.SendBatch(ctx, updates).Close()
}

func filterUses(node *expressions.Node, match func(string) bool) bool {
	var uses func(*expressions.Formula) bool
	uses = func(f *expressions.Formula) bool {
		return f != nil && (f.Field != "" && match(f.Field) || uses(f.Left) || uses(f.Right) || slices.ContainsFunc(f.Args, uses))
	}
	a, b := node.Operands()
	return uses(a) || uses(b) || slices.ContainsFunc(node.Args, func(child *expressions.Node) bool { return filterUses(child, match) })
}
