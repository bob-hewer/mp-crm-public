package postgres

import (
	"context"
	"maps"
	"slices"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/workflows"
)

// Validate the current draft as well as the active version. Old immutable
// versions are retained for audit. A suspended run still owns its bindings.
func checkWorkflowDependencies(ctx context.Context, tx pgx.Tx, uses archivePaths) error {
	rows, err := tx.Query(ctx, `SELECT key,draft FROM `+workflowDrafts+` WHERE deleted_at IS NULL
 UNION ALL SELECT v.key,v.definition FROM `+workflowVersions+` v
 JOIN `+workflowDrafts+` d ON d.key=v.key WHERE d.active=v.version OR EXISTS(
  SELECT FROM `+workflowRuns+` r WHERE r.key=v.key AND r.version=v.version AND r.status IN ('pending','running','waiting'))
 ORDER BY 1`)
	if err != nil {
		return err
	}
	var key string
	var definition workflows.Definition
	_, err = pgx.ForEachRow(rows, []any{&key, &definition}, func() error {
		err := uses.workflow(key, definition)
		definition = workflows.Definition{}
		return err
	})
	return err
}

func (uses archivePaths) workflow(key string, definition workflows.Definition) error {
	// Only schema bindings are references. Labels, literals, input parameters
	// and frame aliases may legitimately share an archived field's spelling.
	location := definition.Label + " · " + key
	var blocked error
	check := func(object string, fields ...string) {
		if object == "" || blocked != nil {
			return
		}
		for _, field := range fields {
			if blocked = uses.dependency(object, field, "workflow", location); blocked != nil {
				return
			}
		}
	}
	filter := func(object string, raw []byte) {
		if blocked == nil && len(raw) > 0 {
			blocked = uses.filterDependency(object, location, raw, "workflow")
		}
	}
	obj := definition.Object
	check(obj, definition.Trigger.DateField)
	for _, param := range definition.Parameters {
		check(param.Target, "")
	}
	for _, trigger := range append(slices.Clone(definition.Trigger.Conditions), definition.Trigger.EventCondition) {
		check(obj, trigger.Fields...)
		check(obj, trigger.RelationKey)
		check(trigger.TargetKey, "")
		filter(obj, trigger.Filter)
		filter(obj, trigger.BeforeFilter)
	}
	if blocked != nil {
		return blocked
	}
	nodes := definition.ExecutionNodes()
	for _, id := range slices.Sorted(maps.Keys(nodes)) {
		node := nodes[id]
		location = definition.Label + " · " + key + " · " + id
		check(node.Object, "")
		check(node.Object, node.Fields...)
		if node.Query != nil {
			filter(node.Object, node.Query.Filter)
			for _, sort := range node.Query.Sort {
				check(node.Object, sort.Field)
			}
		}
		if node.HTTP != nil {
			check(obj, node.HTTP.BodyFields...)
		}
		for _, param := range node.Form {
			check(param.Target, "")
		}
		for _, command := range node.Commands {
			check(command.Object, command.Field)
			check(command.TargetObject, "")
			check(command.Object, slices.Sorted(maps.Keys(command.Values))...)
		}
		if blocked != nil {
			return blocked
		}
	}
	return nil
}
