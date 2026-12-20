package postgres

import (
	"reflect"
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

// CRM quick entry inherits the root at save. Resolve existing links for the
// same access checks as an explicit choice, without creating a root here.
func (t *recordTx) previewCRMPlacement(task *records.Record, placement records.TaskPlacement) error {
	ctx := placement.Context
	if !task.IsDraft() || !taskBoardObject(t.cat, ctx.Object) {
		return records.ErrInvalid
	}
	if err := t.taskContextAccess(ctx, true); err != nil {
		return err
	}
	root, err := t.rootPeer(ctx)
	if err != nil {
		return err
	}
	values := task.Current()
	if requested := values["parentTaskId"]; requested != nil && requested != root.ID {
		return errUnavailablePath
	}
	if root.ID != "" {
		row, err := t.rootRow(root, []string{"list"})
		if err != nil {
			return err
		}
		list, visible := row.Values["listId"]
		if !visible {
			return errUnavailablePath
		}
		placement.Changes["parentTaskId"] = root.ID
		if list != nil {
			placement.Changes["listId"] = list
		}
	}
	if requested := values["listId"]; requested != nil && requested != placement.Changes["listId"] {
		return errUnavailablePath
	}
	return nil
}

// Apply only authorized local links to a separate projection. Never change
// the server draft or the $source bindings of user or catalog predicates.
func (t *recordTx) taskPlacementInputs(inputs *queryInputs, changes map[string]any) (*queryInputs, error) {
	if len(changes) == 0 {
		return inputs, nil
	}
	root := inputs.graph.Root()
	ref := root.Ref()
	node := records.Node{Object: ref.Object, ID: ref.ID, Version: root.Version(), Values: changes}
	repo := RecordRepository{transaction: t}
	issues, err := repo.PreviewDraft(t.ctx, t.actor, node, nil, map[records.Ref]map[string]any{ref: changes})
	if err != nil {
		return nil, err
	}
	if len(issues) != 0 {
		return nil, &issues[0]
	}
	preview := &queryInputs{graph: inputs.graph.Clone(), masks: inputs.masks}
	return preview, preview.graph.Root().Assign(changes)
}

// Use the task's placement, independent of the page or filter that opened
// the picker. A list has priority over a secondary link to a CRM record.
func (t *recordTx) scopeTaskCandidates(plan *selection, source *queryInputs, placement records.TaskPlacement, field string) error {
	if placement.Context.ID != "" {
		if err := t.previewCRMPlacement(source.graph.Root(), placement); err != nil {
			return err
		}
	}
	inputs, err := t.taskPlacementInputs(source, placement.Changes)
	if err != nil {
		return err
	}
	task := inputs.graph.Root()
	anchor := task.Ref()
	links := func(field string) ([]records.Ref, error) {
		refs, err := inputs.sourceLinks(t, task, field)
		if err == nil && len(refs) > 0 && !t.relationIdentityVisible("Task", field, inputs.masks[anchor]) {
			return nil, errUnavailablePath
		}
		return refs, err
	}
	if field == "assignee" {
		return t.scopeTaskAssignees(plan, inputs.graph, links, placement.Context)
	}
	types, err := links("taskType")
	if err != nil {
		return err
	}
	if len(types) > 0 {
		row, err := t.rootRow(types[0], []string{"board"})
		if err != nil {
			return err
		}
		board, visible := row.Values["boardId"]
		if !visible {
			return errUnavailablePath
		}
		if board != nil {
			plan.from += " AND o.id=" + addArg(&plan.args, board)
		}
	}
	lists, err := links("list")
	if err != nil {
		return err
	}
	if len(lists) > 0 {
		list, err := t.rootRow(lists[0], []string{"board"})
		if err != nil {
			return err
		}
		owned := "o." + attr("listId") + "=" + addArg(&plan.args, list.ID)
		if pinned, ok := list.Values["boardId"].(string); ok {
			owned += " OR o.id=" + addArg(&plan.args, pinned)
		}
		plan.from += " AND (" + owned + ")"
		return nil
	}

	if placement.Context.ID != "" {
		plan.from += " AND o." + attr("crmObject") + "=" + addArg(&plan.args, placement.Context.Object)
		return nil
	}
	id := anchor.ID
	if task.IsDraft() {
		parents, err := links("parentTask")
		if err != nil {
			return err
		}
		if len(parents) == 0 {
			return errUnavailablePath
		}
		id = parents[0].ID
	}
	values := task.Current()
	object, err := t.taskBoardSource(id, values, task.IsDraft(), placement.Changes)
	if err != nil {
		return err
	}
	if object != "" && taskBoardObject(t.cat, object) {
		plan.from += " AND o." + attr("crmObject") + "=" + addArg(&plan.args, object)
		return nil
	}
	// Legacy unowned boards have no workspace to select them from. Keep
	// an existing assignment visible without suggesting unrelated boards.
	if current, ok := values["boardId"].(string); ok && !task.IsDraft() {
		plan.from += " AND o.id=" + addArg(&plan.args, current) + " AND o." + attr("listId") +
			" IS NULL AND o." + attr("crmObject") + " IS NULL AND NOT " + pinnedTaskBoard("o.id")
		return nil
	}
	return errUnavailablePath
}

// Only a CRM root establishes a workspace for the task and its children.
// A legacy imported location applies to the saved task alone.
func (t *recordTx) taskBoardSource(id string, values map[string]any, inherited bool, changes map[string]any) (string, error) {
	if !inherited && values["importedLocation"] != nil {
		object, _ := values["importedLocationObject"].(string)
		if values["importedLocation"] != "crm" || !taskBoardObject(t.cat, object) {
			return "", nil
		}
		// A legacy placement can exist without any link. If an explicit
		// link does exist, the workspace requires a readable, active source.
		if ok, err := t.inCRMTaskScope(object, []string{id}); err != nil || !ok {
			return "", err
		}
		return object, nil
	}
	if inherited {
		changes = nil // The draft's parent ID is already the start of this lookup.
	}
	link, err := t.taskContextAt(id, changes)
	if err != nil || !link.owner || !link.active || !link.visiblePath {
		return "", err
	}
	return link.target.Object, t.readableTarget(link.target)
}

func pinnedTaskBoard(id string) string {
	return "EXISTS (SELECT FROM " + objectTable("TaskList") + " pinned WHERE " + activeKeyPredicate("TaskList", "pinned") + " pinned." + attr("boardId") + "=" + id + ")"
}

// Run only after all graph nodes exist. A client can supply a board together
// with its list. Older clients can still link an existing TaskList.board.
func (g *recordGraph) syncTaskBoards() error {
	t := g.t
	if !t.hasBoardOwners() {
		return nil
	}
	var lists, placements, branches, boards []string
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
			if parentChanged && !n.create {
				branches = append(branches, n.ref.ID)
			} else if len(n.data.Relations["board"]) != 0 {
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
	return t.checkCRMBoardPlacement(placements, branches)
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
	return plan.persistTaskDefaults(graph, []string{"name", "outcome", "position", "board"})
}

// Initial structure is a consequence of an authorized list or board write.
// The temporary grants apply only to the fixed graph built by the server.
// Callers still need their own permissions for explicit boards and columns.
func (g *recordGraph) persistTaskDefaults(graph *records.Graph, fields []string) error {
	t, object := g.t, g.root.Object
	d, err := t.decision(object)
	if err != nil {
		return err
	}
	if d.AllowsObject(object, "create") {
		_, err = g.persistGraph(graph)
		return err
	}
	defer t.taskStructureGrants(object, d, fields, "read", "create", "relate")()
	saved, err := g.persistGraph(graph)
	if err != nil {
		return err
	}
	// Save hooks must not use this authority to expand the command.
	if len(saved.Records()) != len(graph.Records()) || len(saved.MembershipEdits()) != 0 {
		return records.ErrForbidden
	}
	for _, source := range graph.Records() {
		row, ok := saved.Lookup(source.Ref())
		if !ok || !reflect.DeepEqual(row.Assignments(), source.Assignments()) {
			return records.ErrForbidden
		}
	}
	return nil
}

// A list or board can be archived and restored with its own
// generated structure. Check the physical ownership links even for old tombstones.
// No standalone board or column command goes through this path.
func (t *recordTx) taskStructureCascade(p *lifecyclePlan, object, action string, versions map[string]int64) (func(), error) {
	if !t.hasBoardOwners() {
		return nil, nil
	}
	d, err := t.decision(object)
	if err != nil || d.AllowsObject(object, action) {
		return nil, err
	}
	parent, field := "TaskList", "listId"
	if object == "TaskStage" {
		parent, field = "TaskBoard", "boardId"
	}
	parents := sortedKeys(p.versions[parent])
	if len(parents) == 0 {
		return nil, nil
	}
	query := "SELECT count(*) FROM " + objectTable(object) + " o WHERE o.id=ANY($1::text[]::uuid[]) AND o." + attr(field) + "=ANY($2::text[]::uuid[])"
	var count int
	if err := t.QueryRow(t.ctx, query, sortedKeys(versions), parents).Scan(&count); err != nil || count != len(versions) {
		return nil, err
	}
	return t.taskStructureGrants(object, d, nil, "read", "delete"), nil
}

// Only the internal write uses these narrowly scoped actions. Never change
// the role policy, override an existing field limit or cache a decision for
// the user's next command, even when it shares the transaction.
func (t *recordTx) taskStructureGrants(object string, original metadata.RecordAccess, fields []string, actions ...string) func() {
	decision := original
	decision.Grants = slices.Clone(original.Grants)
	for _, action := range actions {
		if decision.Scopes(action) == 0 {
			decision.Grants = append(decision.Grants, metadata.RoleGrant{Action: action, Scope: "own", Fields: fields})
		}
	}
	membership := t.membership
	t.decisions[object] = decision
	return func() {
		// A graph hook can invalidate the membership cache.
		if membership == t.membership {
			t.decisions[object] = original
		} else {
			delete(t.decisions, object)
		}
		for key := range t.permissions {
			if key[0] == object {
				delete(t.permissions, key)
			}
		}
	}
}

// A board never establishes a CRM link by itself. Use the same selection as
// the workspace, including inherited links and explicit imported locations.
func (t *recordTx) checkCRMBoardPlacement(ids, branches []string) error {
	if len(ids)+len(branches) == 0 {
		return nil
	}
	rows, err := t.Query(t.ctx, `SELECT b.`+attr("crmObject")+`, array_agg(o.id::text)
		FROM `+objectTable("Task")+` o JOIN `+objectTable("TaskBoard")+` b ON b.id=o.`+attr("boardId")+`
		WHERE `+activeKeyPredicate("Task", "o")+` o.id IN (`+affectedTaskIDs()+`)
		AND b.`+attr("crmObject")+` IS NOT NULL GROUP BY b.`+attr("crmObject"), ids, branches)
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
		ok, err := t.inCRMTaskScope(group.Object, group.IDs)
		if err != nil {
			return err
		}
		if !ok {
			return taskInvalid("task_destination")
		}
	}
	return nil
}

func (t *recordTx) inCRMTaskScope(object string, ids []string) (bool, error) {
	if err := t.allow("Task", "read"); err != nil {
		return false, err
	}
	plan := t.baseSelection("Task")
	if err := t.scopeCRMTasks(&plan, object); err != nil {
		return false, err
	}
	var count int
	query := "SELECT count(*)" + plan.tables + plan.from + " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
	if err := t.QueryRow(t.ctx, query, plan.args...).Scan(&count); err != nil {
		return false, err
	}
	return count == len(ids), nil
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
		if err = t.newGraph(board.Root().Ref()).persistTaskDefaults(board, []string{"name", "list"}); err != nil {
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
