package postgres

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

// Limit the whole transition, including descendants discovered in the database.
const maxCascadeRecords = 2048

type lifecyclePlan struct {
	versions map[string]map[string]int64
	all      map[string]int64
	parent   map[string]string
	repair   *records.Node
}

func (p *lifecyclePlan) add(object, id string, version int64, parent string) error {
	if _, seen := p.all[id]; seen {
		return nil
	}
	if len(p.all) >= maxCascadeRecords {
		return records.ErrCascadeLimit
	}
	if p.versions[object] == nil {
		p.versions[object] = map[string]int64{}
	}
	p.versions[object][id] = version
	p.all[id] = version
	if parent != "" {
		p.parent[id] = parent
	}
	return nil
}

// Traverse by frontier, not once per record. UUIDs are global across objects.
// A child enters the plan only on losing its last active peer in this relation.
// A later frontier can therefore pick up a child shared by two branches.
func (t *recordTx) planLifecycle(object, action string, roots map[string]int64) (*lifecyclePlan, error) {
	if action != "archive" && action != "delete" && action != "restore" {
		return nil, records.ErrInvalid
	}
	ids, err := t.lockLifecycle(object, action, roots)
	if err != nil {
		return nil, err
	}
	p := &lifecyclePlan{versions: map[string]map[string]int64{}, all: map[string]int64{}, parent: map[string]string{}}
	for _, id := range ids {
		if err := p.add(object, id, roots[id], ""); err != nil {
			return nil, err
		}
	}
	frontier := map[string][]string{object: ids}
	for len(frontier) > 0 {
		next := map[string][]string{}
		var err error
		if action == "restore" {
			err = t.restoreChildren(p, frontier, next)
		} else {
			err = t.cascadeChildren(p, frontier, next)
		}
		if err != nil {
			return nil, err
		}
		for _, obj := range sortedKeys(next) {
			versions := map[string]int64{}
			for _, id := range next[obj] {
				versions[id] = p.all[id]
			}
			if err := t.lockCascadeChildren(p, obj, action, versions); err != nil {
				return nil, err
			}
		}
		frontier = next
	}
	return p, nil
}

func (t *recordTx) lockCascadeChildren(p *lifecyclePlan, object, action string, versions map[string]int64) error {
	if object == "TaskBoard" || object == "TaskStage" {
		release, err := t.taskStructureCascade(p, object, action, versions)
		if err != nil {
			return err
		}
		if release != nil {
			defer release()
		}
	}
	ids, err := t.lockLifecycle(object, action, versions)
	if err != nil || action == "restore" {
		return err
	}
	return t.checkReadableTargets(object, ids)
}

// Only follow the original cause of removal. Unrelated tombstones and
// later independent deletions cannot be revived by restoring a former peer.
func (t *recordTx) restoreChildren(p *lifecyclePlan, frontier, next map[string][]string) error {
	var parents []string
	for _, ids := range frontier {
		parents = append(parents, ids...)
	}
	rows, err := t.Query(t.ctx, `SELECT i.object_key, l.id::text, l.version, l.cascade_parent::text
		FROM `+lifecycle+` l
		JOIN `+lifecycle+` root ON root.id=l.cascade_parent AND root.cascade_id=l.cascade_id
		JOIN `+accountIdentities+` i ON i.id=l.id
		WHERE l.cascade_parent=ANY($1::text[]::uuid[]) AND l.deleted_at IS NOT NULL
		LIMIT $2`, parents, maxCascadeRecords+1)
	if err != nil {
		return err
	}
	return p.collect(rows, next)
}

func (t *recordTx) cascadeChildren(p *lifecyclePlan, frontier, next map[string][]string) error {
	// Freeze the set at the start of this wave. A peer selected in this
	// wave may be the last one removed in the next wave.
	selected := sortedKeys(p.all)
	if err := t.cascadeCRMTasks(p, frontier, next); err != nil {
		return err
	}
	for _, obj := range sortedKeys(t.defs.Objects) {
		def := t.defs.Objects[obj]
		for _, field := range sortedKeys(def.Relations) {
			rel := def.Relations[field]
			if !rel.CascadeDelete || string(def.Fields[field].Settings["archived"]) == "true" || string(def.Fields[field].Settings["deleted"]) == "true" {
				continue
			}
			var parents []string
			for _, target := range rel.Targets {
				parents = append(parents, frontier[target]...)
			}
			if len(parents) == 0 {
				continue
			}
			b, _ := t.cat.RelationBinding(obj, field)
			table, key, member := relationStorage(b)
			// Count all active peers, including ones outside the caller's view.
			// If multiple roots remove the last links together, retain one stable
			// trigger for a later partial restore. Polymorphic endpoints share storage.
			stmt := `SELECT $3::text, l.id::text, l.version, min(e.` + member + `::text)
				FROM ` + table + ` e
				JOIN ` + lifecycle + ` l ON l.id=e.` + key + `
				JOIN ` + accountIdentities + ` i ON i.id=l.id AND i.object_key=$3
				WHERE e.` + member + `=ANY($1::text[]::uuid[]) AND l.deleted_at IS NULL
				AND l.id<>ALL($2::text[]::uuid[]) AND NOT EXISTS (
					SELECT FROM ` + table + ` keep
					LEFT JOIN ` + lifecycle + ` peer ON peer.id=keep.` + member + `
					WHERE keep.` + key + `=l.id AND keep.` + member + `<>ALL($2::text[]::uuid[])
					AND peer.deleted_at IS NULL
				)
				GROUP BY l.id,l.version ORDER BY l.id LIMIT $4`
			rows, err := t.Query(t.ctx, stmt, parents, selected, obj, maxCascadeRecords+1)
			if err != nil {
				return err
			}
			if err = p.collect(rows, next); err != nil {
				return err
			}
		}
	}
	return nil
}

// A CRM root is owned through task_contexts, outside the ordinary relation
// catalog. Follow only that edge and its task hierarchy. Collecting through
// the normal plan keeps the same authorization, size and restore rules.
func (t *recordTx) cascadeCRMTasks(p *lifecyclePlan, frontier, next map[string][]string) error {
	if _, ok := t.cat.RelationBinding("Task", "parentTask"); !ok {
		return nil
	}
	var sources []string
	for object, ids := range frontier {
		if object != "Task" {
			sources = append(sources, ids...)
		}
	}
	// A root left behind by a legacy deletion can itself be the selected
	// record. Active ownership is checked again by applyLifecycle.
	var standalone []string
	for _, id := range frontier["Task"] {
		if p.parent[id] == "" {
			standalone = append(standalone, id)
		}
	}
	if len(sources) == 0 && len(standalone) == 0 {
		return nil
	}
	// Standalone recovery uses the native root marker. Schemas from before
	// its promotion still have the ownership edge, but no marker column.
	standaloneRoot := "FALSE"
	if _, _, exists := t.cat.RecordField("Task", "isCrmRoot"); exists {
		standaloneRoot = "o." + attr("isCrmRoot") + " IS TRUE"
	}
	rows, err := t.Query(t.ctx, `WITH RECURSIVE tree(id, parent, version) AS (
		SELECT c.task_id, c.context_id, l.version FROM `+taskContexts+` c
		JOIN `+lifecycle+` l ON l.id=c.task_id AND l.deleted_at IS NULL
		WHERE c.crm_root AND c.context_id=ANY($1::text[]::uuid[])
		UNION
		SELECT o.id, NULL::uuid, l.version FROM `+objectTable("Task")+` o
		JOIN `+lifecycle+` l ON l.id=o.id
		WHERE o.id=ANY($3::text[]::uuid[]) AND `+standaloneRoot+`
		UNION
		SELECT o.id, tree.id, l.version FROM tree
		JOIN `+objectTable("Task")+` o ON o.`+attr("parentTaskId")+`=tree.id
		JOIN `+lifecycle+` l ON l.id=o.id AND l.deleted_at IS NULL
	) SELECT 'Task', id::text, version, parent::text FROM tree WHERE parent IS NOT NULL LIMIT $2`, sources, maxCascadeRecords+1, standalone)
	if err != nil {
		return err
	}
	return p.collect(rows, next)
}

func (p *lifecyclePlan) collect(rows pgx.Rows, next map[string][]string) error {
	var obj, id, parent string
	var version int64
	_, err := pgx.ForEachRow(rows, []any{&obj, &id, &version, &parent}, func() error {
		if _, known := p.all[id]; known {
			return nil
		}
		if err := p.add(obj, id, version, parent); err != nil {
			return err
		}
		next[obj] = append(next[obj], id)
		return nil
	})
	return err
}

func (t *recordTx) changeTrash(object, action string, versions map[string]int64) error {
	p, err := t.planLifecycle(object, action, versions)
	if err != nil {
		return err
	}
	return t.applyLifecycle(p, action)
}

func (t *recordTx) markLifecycle(p *lifecyclePlan, restoring bool) error {
	ids := sortedKeys(p.all)
	if restoring || len(p.parent) == 0 {
		stamp := "transaction_timestamp()"
		increment := "1"
		args := []any{ids}
		if restoring {
			stamp = "NULL"
			if p.repair != nil {
				// The ordinary graph write will advance the repaired root.
				increment = "CASE WHEN id=$2::uuid THEN 0 ELSE 1 END"
				args = append(args, p.repair.ID)
			}
		}
		_, err := t.Exec(t.ctx, "UPDATE "+lifecycle+" SET version=version+"+increment+", deleted_at="+stamp+",cascade_id=NULL,cascade_parent=NULL WHERE id=ANY($1::text[]::uuid[])", args...)
		return err
	}
	parents := make([]string, len(ids))
	for i, id := range ids {
		parents[i] = p.parent[id]
	}
	_, err := t.Exec(t.ctx, "UPDATE "+lifecycle+" l SET version=version+1,deleted_at=transaction_timestamp(),cascade_id=$3,cascade_parent=NULLIF(x.parent,'')::uuid FROM unnest($1::text[],$2::text[]) x(id,parent) WHERE l.id=x.id::uuid", ids, parents, records.NewID())
	return err
}

var errPreviewLifecycle = errors.New("discard lifecycle preview")

func (r *RecordRepository) PreviewLifecycle(ctx context.Context, actor access.Principal, object, id, action string, version int64) (records.LifecyclePreview, error) {
	return r.PreviewLifecycleWithValues(ctx, actor, object, id, action, version, nil)
}

func (r *RecordRepository) PreviewLifecycleWithValues(ctx context.Context, actor access.Principal, object, id, action string, version int64, values map[string]any) (records.LifecyclePreview, error) {
	var result records.LifecyclePreview
	if r.transaction != nil || !slices.Contains([]string{"delete", "archive", "restore"}, action) {
		return result, records.ErrInvalid
	}
	err := r.runMutation(ctx, actor, object, func(t *recordTx) error {
		plan, err := t.planSingleLifecycle(object, id, action, version, values)
		if err != nil {
			return err
		}
		if action != "restore" {
			if err = t.checkReadableTargets(object, []string{id}); err != nil {
				return err
			}
		}
		if err = t.applyLifecycle(plan, action); err != nil {
			return err
		}
		// Previews roll back before the normal commit-time checks. A task
		// could have acquired this type since the menu read its capabilities.
		if action != "restore" && len(plan.versions["TaskType"]) > 0 {
			if err = t.validateTaskGraph(false); err != nil {
				return err
			}
		}
		result = records.LifecyclePreview{Total: len(plan.all), Counts: map[string]int{}}
		for obj, rows := range plan.versions {
			result.Counts[obj] = len(rows)
		}
		return errPreviewLifecycle
	})
	if !errors.Is(err, errPreviewLifecycle) {
		return records.LifecyclePreview{}, err
	}
	return result, nil
}

// Check only records that lose their last active peer. Both preview and
// mutation call this after locking the plan and before changing any rows.
// Batch relation frontiers like page hints but require every input.
func (t *recordTx) checkDeleteConditions(p *lifecyclePlan) error {
	for _, object := range sortedKeys(p.versions) {
		predicate, err := expressions.DeletePredicate(t.cat, object)
		if err != nil {
			return err
		}
		if predicate == nil {
			continue
		}
		refs := make([]records.Ref, 0, len(p.versions[object]))
		for _, id := range sortedKeys(p.versions[object]) {
			refs = append(refs, records.Ref{Object: object, ID: id})
		}
		in := t.ruleInputs(nil)
		in.batchLinks = true
		if err := in.load(refs); err != nil {
			return err
		}
		for _, ref := range refs {
			blocked, err := in.match(ref, records.Ref{}, predicate)
			if err != nil {
				return err
			}
			if blocked {
				return records.ErrForbidden
			}
		}
	}
	return nil
}
