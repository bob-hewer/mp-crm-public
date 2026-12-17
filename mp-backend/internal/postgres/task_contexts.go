package postgres

import (
	"context"
	"errors"
	"math"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

// TaskContexts is the reverse projection of the native task workspace.
// Neither IDs, titles nor a continuation may count a hidden CRM record.
func (r *RecordRepository) TaskContexts(ctx context.Context, p access.Principal, id string, offset int) (tasks.ContextPage, error) {
	if !records.ValidID(id) || offset < 0 || offset > math.MaxInt32 || p.KeyID != "" {
		return tasks.ContextPage{}, records.ErrInvalid
	}
	page := tasks.ContextPage{Items: []tasks.Context{}}
	err := r.run(ctx, p, func(t *recordTx) error {
		task := records.Ref{Object: "Task", ID: id}
		edit := t.checkTaskContextUpdate(task)
		if edit != nil {
			if !hiddenCollaborationTarget(edit) {
				return edit
			}
			if err := t.readableTarget(task); err != nil {
				return err
			}
		}
		page.CanAttach = edit == nil
		if err := t.readTaskContexts(task, offset, &page); err != nil {
			return err
		}
		if offset == 0 {
			return t.taskTemplates(task, &page)
		}
		return nil
	})
	if err != nil {
		return tasks.ContextPage{}, err
	}
	return page, nil
}

// A hidden or archived target still occupies the single link. Callers must
// check the path and the CRM row separately before projecting its identity.
type taskLink struct {
	target      records.Ref
	visiblePath bool
	active      bool
}

// Follow parents up to the nearest CRM owner. UNION bounds malformed cycles.
// Legacy direct links stay intact, with a stable preference for active records
// in the former context list order when there is no inherited owner.
func (t *recordTx) taskContextLink(id string) (taskLink, error) {
	args := []any{id}
	read := t.scopeFilter("Task", t.decisions["Task"], "read", &args)
	parent := t.visibleTaskParent(&args)
	query := `WITH RECURSIVE lineage(id,visible) AS (
		SELECT $1::uuid,TRUE
		UNION
		SELECT o.` + attr("parentTaskId") + `, p.visible AND l.deleted_at IS NULL AND ` + read + ` AND ` + parent + `
		FROM lineage p JOIN ` + objectTable("Task") + ` o ON o.id=p.id JOIN ` + lifecycle + ` l ON l.id=o.id
		WHERE o.` + attr("parentTaskId") + ` IS NOT NULL AND NOT EXISTS (
			SELECT FROM ` + taskContexts + ` r WHERE r.task_id=p.id AND r.crm_root)
	)
	SELECT i.object_key,i.id::text,p.visible AND l.deleted_at IS NULL AND ` + read + `,c.deleted_at IS NULL
	FROM lineage p JOIN ` + taskContexts + ` tc ON tc.task_id=p.id
	JOIN ` + objectTable("Task") + ` o ON o.id=p.id JOIN ` + lifecycle + ` l ON l.id=o.id
	JOIN ` + accountIdentities + ` i ON i.id=tc.context_id JOIN ` + lifecycle + ` c ON c.id=i.id
	WHERE tc.crm_root OR p.id=$1
	ORDER BY tc.crm_root DESC,(c.deleted_at IS NULL) DESC,i.object_key,i.id LIMIT 1`
	var link taskLink
	err := t.QueryRow(t.ctx, query, args...).Scan(&link.target.Object, &link.target.ID, &link.visiblePath, &link.active)
	if errors.Is(err, pgx.ErrNoRows) {
		return taskLink{}, nil
	}
	return link, err
}

func (t *recordTx) readTaskContexts(task records.Ref, offset int, page *tasks.ContextPage) error {
	link, err := t.taskContextLink(task.ID)
	if err != nil || link.target.ID == "" {
		return err
	}
	page.CanAttach = false
	ref := link.target
	if offset > 0 || !link.visiblePath || !link.active || !t.taskContextObject(ref.Object) {
		return nil
	}
	title := t.cat.TitleField(ref.Object)
	row, err := t.rootRow(ref, []string{title})
	if hiddenCollaborationTarget(err) {
		return nil
	}
	if err != nil {
		return err
	}
	name, _ := row.Values[title].(string)
	page.Items = append(page.Items, tasks.Context{Object: ref.Object, ID: ref.ID, Title: name})
	return nil
}

// V1 selected the task list first. An explicit workspace location can be
// independent of CRM links. Infer a location from accessible links only for
// tasks without that source state, just as in the task workspace.
func (t *recordTx) taskTemplates(task records.Ref, page *tasks.ContextPage) error {
	plan := t.baseSelection("Task")
	var list, location, crm *string
	var mask metadata.RowScopes
	placement := "NULL::text,NULL::text"
	if _, _, exists := t.cat.RecordField("Task", "importedLocationObject"); exists {
		placement = "o." + attr("importedLocation") + ",o." + attr("importedLocationObject")
	}
	query := "SELECT o." + attr("listId") + "::text," + plan.mask + "," + placement + plan.tables + plan.from + " AND o.id=" + addArg(&plan.args, task.ID)
	err := t.QueryRow(t.ctx, query, plan.args...).Scan(&list, &mask, &location, &crm)
	if err != nil {
		return err
	}
	if !t.decisions["Task"].PermitsValue("read", mask, "list", "listId") || !t.cat.AttributeUse("Task", "listId").Visible {
		return nil
	}
	scope := "inbox"
	if list != nil {
		if err := t.readableTarget(records.Ref{Object: "TaskList", ID: *list}); hiddenCollaborationTarget(err) {
			return nil
		} else if err != nil {
			return err
		}
		scope = "list:" + *list
	} else if location != nil && *location == "crm" {
		if crm == nil || !t.taskContextObject(*crm) || !t.cat.TasksEnabled(*crm) {
			return nil
		}
		if err := t.allow(*crm, "read"); hiddenCollaborationTarget(err) {
			return nil
		} else if err != nil {
			return err
		}
		scope = "crm:" + *crm
	} else if location == nil && len(page.Items) > 0 {
		scope = "crm:" + page.Items[0].Object
	}
	// Field availability follows the authorized workspace even when no
	// workspace-specific card template has been published.
	page.Scope = scope
	compact, detail := tasks.LayoutKey("compact", scope), tasks.LayoutKey("detail", scope)
	var keys []string
	err = t.QueryRow(t.ctx, "SELECT ARRAY(SELECT layout_key FROM "+layouts+" WHERE object_key='Task' AND layout_key IN ($1,$2))", compact, detail).Scan(&keys)
	if err != nil {
		return err
	}
	page.Templates = map[string]string{}
	for _, key := range keys {
		if key == compact {
			page.Templates["compact"] = key
		} else {
			page.Templates["detail"] = key
		}
	}
	return nil
}
