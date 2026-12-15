package postgres

import (
	"context"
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

func (t *recordTx) readTaskContexts(task records.Ref, offset int, page *tasks.ContextPage) error {
	rows, err := t.Query(t.ctx, "SELECT DISTINCT i.object_key FROM "+taskContexts+" tc JOIN "+accountIdentities+" i ON i.id=tc.context_id WHERE tc.task_id=$1 ORDER BY i.object_key", task.ID)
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
			relation = t.scopeFilter(object, d, "relate", &plan.args)
		}
		title := t.relationTitle(object)
		label := "NULL::text"
		if title != "" {
			label = "o." + attr(title)
		}
		query := "SELECT o.id::text," + label + "," + plan.mask + ",(" + relation + ") AND NOT tc.crm_root" + plan.tables +
			" JOIN " + taskContexts + " tc ON tc.context_id=o.id" + plan.from + " AND tc.task_id=" + addArg(&plan.args, task.ID) +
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
		object := page.Items[0].Object
		if page.NextOffset != nil || page.Items[len(page.Items)-1].Object != object {
			return nil
		}
		scope = "crm:" + object
	}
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
