package postgres

import (
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// This is an editable record name. No identity or protection depends on it.
const defaultTaskBoardName = "Основная"

// Ordinary editable columns, including two distinct unfinished stages.
// The first open column is only the initial selection for a new task.
var initialTaskStages = [...]struct{ Name, Outcome string }{
	{"Новый", "open"},
	{"В работе", "open"},
	{"Завершен", "completed"},
	{"Отменен", "cancelled"},
}

func taskBoardObject(c *metadata.Catalog, object string) bool {
	return eligibleTaskContext(c, object) && c.TasksEnabled(object)
}

func (t *recordTx) hasBoardOwners() bool {
	_, ok := t.cat.RelationBinding("TaskBoard", "list")
	return ok
}

func (t *recordTx) readableBoardObjects() []string {
	var objects []string
	if t.membership != nil {
		for object := range t.defs.Objects {
			if taskBoardObject(t.cat, object) && t.cat.ObjectUse(object).Visible {
				if d, ok := t.cat.RecordPermissions(object, *t.membership); ok && d.AllowsObject(object, "read") {
					objects = append(objects, object)
				}
			}
		}
	}
	return objects
}

// Run only after all graph nodes exist. A client can supply a board together
// with its list. Older clients can still link an existing TaskList.board.
func (g *recordGraph) syncTaskBoards() error {
	t := g.t
	if !t.hasBoardOwners() {
		return nil
	}
	var lists, placements, boards []string
	for _, n := range g.nodes {
		switch n.ref.Object {
		case "TaskList":
			_, changed := n.data.Relations["board"]
			if n.create || changed {
				lists = append(lists, n.ref.ID)
			}
		case "TaskBoard":
			object, _ := n.data.Columns["crmObject"].(string)
			if n.create && (object != "" || len(n.data.Relations["list"]) > 0) {
				boards = append(boards, n.ref.ID)
			}
			if object == "" {
				continue
			}
			if len(n.data.Relations["list"]) > 0 || !taskBoardObject(t.cat, object) {
				return taskInvalid("task_destination")
			}
			if err := t.allow(object, "read"); err != nil {
				return err
			}
		case "Task":
			_, parentChanged := n.data.Relations["parentTask"]
			if len(n.data.Relations["board"]) != 0 || parentChanged {
				placements = append(placements, n.ref.ID)
			}
		}
	}
	if err := t.ensureTaskListBoards(lists); err != nil {
		return err
	}
	for _, board := range boards {
		if err := t.startTaskBoard(board); err != nil {
			return err
		}
	}
	return t.checkCRMBoardPlacement(placements)
}

func (t *recordTx) startTaskBoard(board string) error {
	if has, err := t.boardHasStages(board); err != nil || has {
		return err
	}
	graph, err := records.NewGraphWithRoots(t.cat, "TaskStage", records.Row{}, len(initialTaskStages))
	if err != nil {
		return err
	}
	var ids []string
	for position, column := range initialTaskStages {
		node := graph.Root()
		if position > 0 {
			node, err = graph.Draft("TaskStage")
			if err != nil {
				return err
			}
		}
		ids = append(ids, node.Ref().ID)
		if err = node.Assign(map[string]any{"name": column.Name, "outcome": column.Outcome, "position": int64(position), "boardId": board}); err != nil {
			return err
		}
	}
	plan := t.newGraph(graph.Root().Ref())
	plan.batchRoots = ids
	_, err = plan.persistGraph(graph)
	return err
}

// A board never establishes a CRM link by itself. Use the same selection as
// the workspace, including inherited links and explicit imported locations.
func (t *recordTx) checkCRMBoardPlacement(ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	rows, err := t.Query(t.ctx, `SELECT b.`+attr("crmObject")+`, array_agg(o.id::text)
		FROM `+objectTable("Task")+` o JOIN `+objectTable("TaskBoard")+` b ON b.id=o.`+attr("boardId")+`
		WHERE o.id=ANY($1::text[]::uuid[]) AND b.`+attr("crmObject")+` IS NOT NULL GROUP BY b.`+attr("crmObject"), ids)
	if err != nil {
		return err
	}
	type group struct {
		Object string
		IDs    []string
	}
	groups, err := pgx.CollectRows(rows, pgx.RowToStructByPos[group])
	if err != nil {
		return err
	}
	for _, group := range groups {
		if err := t.allow("Task", "read"); err != nil {
			return err
		}
		plan := t.baseSelection("Task")
		if err := t.scopeCRMTasks(&plan, group.Object); err != nil {
			return err
		}
		var count int
		query := "SELECT count(*)" + plan.tables + plan.from + " AND o.id=ANY(" + addArg(&plan.args, group.IDs) + "::text[]::uuid[])"
		if err := t.QueryRow(t.ctx, query, plan.args...).Scan(&count); err != nil {
			return err
		}
		if count != len(group.IDs) {
			return taskInvalid("task_destination")
		}
	}
	return nil
}

func (t *recordTx) ensureTaskListBoards(lists []string) error {
	if len(lists) == 0 || !t.hasBoardOwners() {
		return nil
	}
	rows, err := t.Query(t.ctx, `SELECT tl.id::text, legacy.id IS NULL,COALESCE(
			legacy.`+attr("crmObject")+` IS NOT NULL OR legacy.`+attr("listId")+`<>tl.id,FALSE)
		FROM `+objectTable("TaskList")+` tl LEFT JOIN `+objectTable("TaskBoard")+` legacy
		ON legacy.id=tl.`+attr("boardId")+` AND `+activeKeyPredicate("TaskBoard", "legacy")+` TRUE
		WHERE tl.id=ANY($1::text[]::uuid[]) AND `+activeKeyPredicate("TaskList", "tl")+`
			(legacy.id IS NOT NULL OR NOT EXISTS (SELECT FROM `+objectTable("TaskBoard")+` b
				WHERE `+activeKeyPredicate("TaskBoard", "b")+` b.`+attr("listId")+`=tl.id))`, lists)
	if err != nil {
		return err
	}
	var missing []string
	var id string
	var create, invalid bool
	_, err = pgx.ForEachRow(rows, []any{&id, &create, &invalid}, func() error {
		if invalid {
			return taskInvalid("task_destination")
		}
		if create {
			missing = append(missing, id)
		}
		return nil
	})
	if err != nil {
		return err
	}
	for _, list := range missing {
		board, err := records.CommandGraph(t.cat, records.Node{Object: "TaskBoard", ID: records.NewID(), Values: map[string]any{"name": defaultTaskBoardName, "listId": list}}, nil)
		if err != nil {
			return err
		}
		if _, err = t.persistGraph(board); err != nil {
			return err
		}
	}
	return nil
}

// Test all affected owners, including lists pinned to legacy boards. In a
// bulk operation exclude every board being removed, and ignore lists that
// are themselves being archived with their owned boards.
func lastTaskBoard(alias, removedBoards, removedLists string) string {
	exclude := "b.id<>" + alias + ".id"
	live := activeKeyPredicate("TaskList", "tl")
	if removedBoards != "" {
		exclude += " AND b.id<>ALL(" + removedBoards + "::text[]::uuid[])"
		live += "tl.id<>ALL(COALESCE(" + removedLists + "::text[]::uuid[],'{}')) AND "
	}
	other := "SELECT FROM " + objectTable("TaskBoard") + " b WHERE " + activeKeyPredicate("TaskBoard", "b") + exclude
	crm := alias + "." + attr("crmObject")
	return `(EXISTS (SELECT FROM ` + objectTable("TaskList") + ` tl WHERE ` + live + `
		(tl.id=` + alias + "." + attr("listId") + ` OR tl.` + attr("boardId") + `=` + alias + `.id)
		AND NOT EXISTS (` + other + ` AND (b.` + attr("listId") + `=tl.id OR b.id=tl.` + attr("boardId") + `)))
		OR (` + crm + ` IS NOT NULL AND NOT EXISTS (` + other + ` AND b.` + attr("crmObject") + `=` + crm + `)))`
}

func (t *recordTx) checkTaskBoardRemoval(ids, lists []string) error {
	var last bool
	query := "SELECT EXISTS(SELECT FROM " + objectTable("TaskBoard") + " o WHERE o.id=ANY($1::text[]::uuid[]) AND " + lastTaskBoard("o", "$1", "$2") + ")"
	if err := t.QueryRow(t.ctx, query, ids, lists).Scan(&last); err != nil {
		return err
	}
	if last {
		return records.ErrConflict
	}
	return nil
}

func (t *recordTx) releaseTaskBoards(p *lifecyclePlan) error {
	ids := sortedKeys(p.versions["TaskBoard"])
	if len(ids) == 0 || !t.hasBoardOwners() {
		return nil
	}
	if err := t.checkTaskBoardRemoval(ids, sortedKeys(p.versions["TaskList"])); err != nil {
		return err
	}

	// Select every affected task, without filtering away inaccessible rows.
	// The ordinary batch writer verifies the entire set and preserves state.
	rows, err := t.Query(t.ctx, `SELECT o.id::text,l.version FROM `+objectTable("Task")+` o JOIN `+lifecycle+` l USING(id)
		WHERE l.deleted_at IS NULL AND o.`+attr("boardId")+`=ANY($1::text[]::uuid[])
		AND o.id<>ALL($2::text[]::uuid[]) ORDER BY o.id LIMIT $3`, ids, sortedKeys(p.all), maxCascadeRecords+1)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[records.VersionedID])
	if err != nil || len(items) == 0 {
		return err
	}
	if len(items)+len(p.all) > maxCascadeRecords {
		return records.ErrCascadeLimit
	}
	cmd := records.BatchCommand{Mode: "atomic", Action: "update", Values: map[string]any{"boardId": nil}}
	if err := t.authorizeBatch("Task", cmd); err != nil {
		return err
	}
	for page := range slices.Chunk(items, records.MaxRequestRecords) {
		cmd.Items = page
		if err := t.applyPage("Task", cmd, "", 0, int64(len(page))); err != nil {
			return err
		}
	}
	return nil
}
