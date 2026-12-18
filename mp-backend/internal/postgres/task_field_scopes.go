package postgres

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// UUIDs in metadata are grouped by their expected target type. One list or
// board can own several fields, and a board ID never substitutes for a list.
func taskScopeReferences(scopes map[string]string) map[string]map[string][]string {
	if len(scopes) == 0 {
		return nil
	}
	targets := make(map[string]map[string][]string)
	for field, scope := range scopes {
		kind, id, scoped := strings.Cut(scope, ":")
		if !scoped {
			continue
		}
		if targets[kind] == nil {
			targets[kind] = make(map[string][]string)
		}
		targets[kind][id] = append(targets[kind][id], field)
	}
	return targets
}

func taskScopeObject(kind string) string {
	if kind == "board" {
		return "TaskBoard"
	}
	return "TaskList"
}

// Scope targets are data, not schema members. Check new assignments under
// the publication lock, without making later unrelated edits depend on a
// previously selected list or board still being active.
func validateTaskFieldTargets(ctx context.Context, tx pgx.Tx, prior, next *metadata.Catalog) error {
	before := prior.TaskFieldScopes()
	after := next.TaskFieldScopes()
	maps.DeleteFunc(after, func(field, scope string) bool { return scope == before[field] })
	refs := taskScopeReferences(after)
	for _, kind := range slices.Sorted(maps.Keys(refs)) {
		targets := refs[kind]
		if kind == "crm" {
			maps.DeleteFunc(targets, func(id string, _ []string) bool { return taskBoardObject(next, id) })
		} else {
			target := taskScopeObject(kind)
			query := "SELECT o.id::text FROM " + objectTable(target) + " o JOIN " + lifecycle +
				" l ON l.id=o.id WHERE o.id=ANY($1::text[]::uuid[]) AND " + activeClause(target) + " ORDER BY o.id FOR SHARE OF l"
			rows, err := tx.Query(ctx, query, slices.Collect(maps.Keys(targets)))
			if err != nil {
				return err
			}
			var id string
			_, err = pgx.ForEachRow(rows, []any{&id}, func() error { delete(targets, id); return nil })
			if err != nil {
				return err
			}
		}
		if len(targets) != 0 {
			id := slices.Min(slices.Collect(maps.Keys(targets)))
			field := slices.Min(targets[id])
			problem := metadata.InvalidSetting("invalid_choice", nil, metadata.ErrInvalidChange)
			return metadata.AtObjectSource("Task", metadata.AtSourcePath(metadata.SourcePointer("settings", "taskFieldScopes", field), problem))
		}
	}
	return nil
}

// The schema can be read independently of a task. A private target must
// neither disclose its ID nor fall back to showing the field everywhere.
func (t *recordTx) visibleTaskFieldScopes(object string) (map[string]string, error) {
	if object != "Task" || t.actor.KeyID != "" {
		return nil, nil
	}
	scopes := t.cat.TaskFieldScopes()
	maps.DeleteFunc(scopes, func(field, _ string) bool {
		return !records.ReadableField(t.cat, t.actor, object, field) ||
			!t.decisions[object].Permits("read", metadata.AnyScope, field)
	})
	for kind, targets := range taskScopeReferences(scopes) {
		for _, fields := range targets {
			for _, field := range fields {
				scopes[field] = "hidden"
			}
		}
		show := func(id string) {
			for _, field := range targets[id] {
				scopes[field] = kind + ":" + id
			}
		}
		if kind == "crm" {
			for id := range targets {
				if !taskBoardObject(t.cat, id) {
					continue
				}
				if err := t.allow(id, "read"); err == nil {
					show(id)
				} else if !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
					return nil, err
				}
			}
			continue
		}
		if !records.ReadableField(t.cat, t.actor, "Task", kind) ||
			!t.decisions["Task"].PermitsValue("read", metadata.AnyScope, kind, kind+"Id") {
			continue
		}
		target := taskScopeObject(kind)
		if err := t.allow(target, "read"); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return nil, err
		}
		plan := t.baseSelection(target)
		ids := slices.Collect(maps.Keys(targets))
		query := "SELECT o.id::text" + plan.tables + plan.from + " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
		rows, err := t.Query(t.ctx, query, plan.args...)
		if err != nil {
			return nil, err
		}
		var id string
		_, err = pgx.ForEachRow(rows, []any{&id}, func() error { show(id); return nil })
		if err != nil {
			return nil, err
		}
	}
	return scopes, nil
}

func attachTaskFieldScopes(schema *records.RecordSchema, scopes map[string]string) {
	maps.DeleteFunc(scopes, func(key, _ string) bool {
		_, projected := schema.Fields[key]
		return !projected
	})
	schema.TaskFieldScopes = scopes
}
