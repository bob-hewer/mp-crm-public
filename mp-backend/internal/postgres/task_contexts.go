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

// A hidden or archived owner still protects its CRM placement. Callers must
// check the path and the CRM row separately before projecting its identity.
type taskLink struct {
	target      records.Ref
	visiblePath bool
	active      bool
	owner       bool
	imported    string
}

// Follow parents up to the nearest CRM owner. UNION bounds malformed cycles.
// Legacy direct links stay intact, with a stable preference for active records
// in the former context list order when there is no inherited owner.
func (t *recordTx) taskContextLink(id string) (taskLink, error) {
	return t.taskContextAt(id, nil)
}

// Only the first hop can be replaced while previewing a parent selection.
// Ownership on the task itself and visibility along the chain still apply.
func (t *recordTx) taskContextAt(id string, changes map[string]any) (taskLink, error) {
	args := []any{id}
	read := t.scopeFilter("Task", t.decisions["Task"], "read", &args)
	parent := t.visibleTaskAttribute("parentTaskId", &args)
	parentID := "o." + attr("parentTaskId")
	if value, changed := changes["parentTaskId"]; changed {
		parentID = "(CASE WHEN o.id=$1 THEN " + addArg(&args, value) + "::uuid ELSE " + parentID + " END)"
	}
	// Keep the anchor even without links: an imported CRM placement
	// can predate the first attachment. Its mode cannot depend on which
	// of the target records happen to be visible to the caller.
	placement := "NULL::text"
	if _, _, exists := t.cat.RecordField("Task", "importedLocationObject"); exists {
		placement = "CASE WHEN " + attr("importedLocation") + "='crm' AND " + attr("listId") +
			" IS NULL THEN " + attr("importedLocationObject") + " END"
	}
	query := `WITH RECURSIVE lineage(id,visible,crm) AS (
		SELECT id,TRUE,` + placement + ` FROM ` + objectTable("Task") + ` WHERE id=$1
		UNION
		SELECT ` + parentID + `, p.visible AND l.deleted_at IS NULL AND ` + read + ` AND ` + parent + `, p.crm
		FROM lineage p JOIN ` + objectTable("Task") + ` o ON o.id=p.id JOIN ` + lifecycle + ` l ON l.id=o.id
		WHERE ` + parentID + ` IS NOT NULL AND NOT EXISTS (
			SELECT FROM ` + taskContexts + ` r WHERE r.task_id=p.id AND r.crm_root)
	)
	SELECT COALESCE(i.object_key,''),COALESCE(i.id::text,''),p.visible AND l.deleted_at IS NULL AND ` + read + `,
		i.id IS NOT NULL AND c.deleted_at IS NULL,COALESCE(tc.crm_root,FALSE),COALESCE(p.crm,'')
	FROM lineage p LEFT JOIN ` + taskContexts + ` tc ON tc.task_id=p.id
	JOIN ` + objectTable("Task") + ` o ON o.id=p.id JOIN ` + lifecycle + ` l ON l.id=o.id
	LEFT JOIN ` + accountIdentities + ` i ON i.id=tc.context_id LEFT JOIN ` + lifecycle + ` c ON c.id=i.id
	WHERE tc.crm_root OR p.id=$1
	ORDER BY tc.crm_root DESC NULLS LAST,(i.object_key=p.crm) DESC NULLS LAST,(c.deleted_at IS NULL) DESC,i.object_key,i.id LIMIT 1`
	var link taskLink
	err := t.QueryRow(t.ctx, query, args...).Scan(&link.target.Object, &link.target.ID, &link.visiblePath, &link.active, &link.owner, &link.imported)
	if errors.Is(err, pgx.ErrNoRows) {
		return taskLink{}, nil
	}
	return link, err
}

func (t *recordTx) readTaskContexts(task records.Ref, offset int, page *tasks.ContextPage) error {
	link, err := t.taskContextLink(task.ID)
	if err != nil {
		return err
	}
	if !link.owner && link.imported == "" {
		page.Multiple = true
		if link.target.ID == "" {
			return nil
		}
		return t.directTaskContexts(task, offset, page)
	}
	if link.target.ID == "" {
		return nil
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

func (t *recordTx) directTaskContexts(task records.Ref, offset int, page *tasks.ContextPage) error {
	rows, err := t.Query(t.ctx, "SELECT DISTINCT i.object_key FROM "+taskContexts+" tc JOIN "+accountIdentities+" i ON i.id=tc.context_id WHERE tc.task_id=$1 AND NOT tc.crm_root ORDER BY i.object_key", task.ID)
	if err != nil {
		return err
	}
	objects, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	// The same target restriction as taskContextAccess, batched by object.
	// Use a normal record selection for the row mask and lifecycle before
	// paging. Title and unlink permissions are separate from visibility.
	remaining := offset
	for _, object := range objects {
		if !t.taskContextObject(object) {
			continue
		}
		if err := t.allow(object, "read"); hiddenCollaborationTarget(err) {
			continue
		} else if err != nil {
			return err
		}
		canRelate := page.CanAttach
		if canRelate {
			if err := t.allow(object, "relate"); hiddenCollaborationTarget(err) {
				canRelate = false
			} else if err != nil {
				return err
			}
		}
		plan := t.baseSelection(object)
		d := t.decisions[object]
		relation := "FALSE"
		if canRelate {
			relation = t.sourceFilter(object, d, "relate", &plan.args, &plan)
		}
		title := t.relationTitle(object)
		label := "NULL::text"
		if title != "" {
			label = "o." + attr(title)
		}
		query := "SELECT o.id::text," + label + "," + plan.mask + ",(" + relation + ")" + plan.tables +
			" JOIN " + taskContexts + " tc ON tc.context_id=o.id" + plan.from + " AND NOT tc.crm_root AND tc.task_id=" + addArg(&plan.args, task.ID) +
			" ORDER BY o.id LIMIT " + addArg(&plan.args, remaining+records.DefaultPageSize+1-len(page.Items))
		rows, err := t.Query(t.ctx, query, plan.args...)
		if err != nil {
			return err
		}
		var item tasks.Context
		var text *string
		var mask metadata.RowScopes
		item.Object = object
		for rows.Next() {
			if err = rows.Scan(&item.ID, &text, &mask, &item.Removable); err != nil {
				rows.Close()
				return err
			}
			if remaining > 0 {
				remaining--
				continue
			}
			if len(page.Items) == records.DefaultPageSize {
				rows.Close()
				next := offset + len(page.Items)
				page.NextOffset = &next
				return nil
			}
			item.Title = ""
			if text != nil && d.PermitsValue("read", mask, title, title) {
				item.Title = *text
			}
			page.Items = append(page.Items, item)
		}
		if err := rows.Err(); err != nil {
			return err
		}
	}
	return nil
}

// Ordinary references never choose the task's workspace or card template.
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
	} else if location == nil && !page.Multiple && len(page.Items) > 0 {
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
