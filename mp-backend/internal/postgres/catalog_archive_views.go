package postgres

import (
	"context"
	"fmt"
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
	if err := verifyLayoutFields(ctx, tx, blocked); err != nil {
		return err
	}
	rows, err := tx.Query(ctx, "SELECT object_key,spec FROM "+savedViews)
	if err != nil {
		return err
	}
	var object string
	var spec records.ViewSpec
	_, err = pgx.ForEachRow(rows, []any{&object, &spec}, func() error {
		dependency := metadata.InvalidSetting("archive_dependency", nil, fmt.Errorf("%w: archive referenced by saved view", metadata.ErrInvalidChange))
		if blocked[object][""] || slices.ContainsFunc(spec.Columns, func(c records.ViewColumn) bool { return blocked[object][c.Field] }) ||
			slices.ContainsFunc(spec.Sort, func(s records.QuerySort) bool { return blocked[object][s.Field] }) {
			return dependency
		}
		if len(spec.Filter) == 0 {
			return nil
		}
		root, err := expressions.Parse(spec.Filter, "")
		if err != nil {
			return dependency
		}
		// Traverse declared relations even if the current query policy
		// temporarily hides a saved path from its owner.
		if filterUses(root, func(path string) bool {
			start := object
			for segment := range strings.SplitSeq(path, ".") {
				key, target, typed := strings.Cut(segment, ":")
				if blocked[start][""] || blocked[start][key] {
					return true
				}
				if !typed {
					b, _ := paths.RelationBinding(start, key)
					target = b.TargetObject
				}
				start = target
			}
			return false
		}) {
			return dependency
		}
		return nil
	})
	return err
}

func filterUses(node *expressions.Node, match func(string) bool) bool {
	var uses func(*expressions.Formula) bool
	uses = func(f *expressions.Formula) bool {
		return f != nil && (f.Field != "" && match(f.Field) || uses(f.Left) || uses(f.Right) || slices.ContainsFunc(f.Args, uses))
	}
	a, b := node.Operands()
	return uses(a) || uses(b) || slices.ContainsFunc(node.Args, func(child *expressions.Node) bool { return filterUses(child, match) })
}
