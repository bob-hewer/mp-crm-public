package postgres

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func taskPrivateObject(object string) bool {
	return object == "Task" || object == "TaskList" || object == "TaskFolder" || object == "TaskBoard" || object == "TaskStage"
}

// Imported lists may have an explicit, immutable owner. Existing and new
// native lists use the author. Visibility and assignment use the same rule.
func (t *recordTx) taskListOwner(alias string) string {
	author := alias + "." + attr("createdById")
	if _, ok := t.cat.RelationBinding("TaskList", "owner"); !ok {
		return author // A pinned catalog can predate the ownership migration.
	}
	return "COALESCE(" + alias + "." + attr("ownerId") + "," + author + ")"
}

// Membership on a shared list is an allowlist only when nonempty. Only a
// personal list grants implicit access to its owner. Keep the actor and
// assignment predicates identical so an inaccessible task cannot be assigned.
func (t *recordTx) taskListAllows(list, subject string) string {
	members := "SELECT FROM " + edgeTable("TaskList", "members") + " tm WHERE tm.source_id=" + list + ".id"
	// Null preserves invitations on older lists and clients, including
	// restores from v1. An explicit pause retains the selection for reuse.
	enabled := "TRUE"
	if _, _, ok := t.cat.RecordField("TaskList", "sharingEnabled"); ok {
		enabled = list + "." + attr("sharingEnabled") + " IS NOT FALSE"
	}
	member := "EXISTS(" + members + " AND tm.target_id=" + subject + ")"
	return "(CASE WHEN " + list + "." + attr("private") + " IS TRUE THEN " +
		t.taskListOwner(list) + " IS NOT DISTINCT FROM " + subject + " OR (" + enabled + " AND " + member + ")" +
		" ELSE NOT EXISTS(" + members + ") OR " + member + " END)"
}

// Save rules may have expanded the graph. Do not reorder authorization for
// a compound edit, an inverse link, a personal list or any other command.
func (g *recordGraph) leavesSharedList() (bool, error) {
	data := g.nodes[g.root.ID].data
	members := data.Relations["members"]
	if len(g.nodes) != 1 || len(data.Columns) != 0 || len(data.Relations) != 1 || len(members) == 0 ||
		slices.Contains(members, records.Ref{Object: "User", ID: g.t.actor.SubjectID}) {
		return false, nil
	}
	for edge := range g.edges {
		if edge.owner != (endpoint{g.root, "members"}) {
			return false, nil
		}
	}
	if err := g.t.checkAccess(g.root, "read", []string{"private", "members"}); err != nil {
		return false, err
	}
	var shared bool
	err := g.t.QueryRow(g.t.ctx, "SELECT "+attr("private")+" IS NOT TRUE FROM "+objectTable("TaskList")+" WHERE id=$1", g.root.ID).Scan(&shared)
	return shared, err
}

// A list can narrow the ordinary row mask but never expand it. Apply this
// before pagination, aggregates and link hydration, including administrators and API users.
func (t *recordTx) taskVisibility(object string, d metadata.RecordAccess, args *[]any) string {
	if !taskPrivateObject(object) {
		return "TRUE"
	}
	if object == "TaskFolder" {
		return t.taskFolderVisibility(args)
	}
	board := object == "TaskBoard" || object == "TaskStage"
	if board && !t.hasBoardOwners() {
		return "TRUE"
	}
	subject := addArg(args, t.actor.SubjectID) + "::uuid"
	if object == "TaskList" {
		return t.taskListAllows("o", subject)
	}
	alias := "o"
	if object == "TaskStage" {
		alias = "owner_board"
	}
	list := alias + "." + attr("listId")
	visible := "(" + list + " IS NULL OR EXISTS (SELECT FROM " + objectTable("TaskList") + " tl WHERE tl.id=" + list + " AND " + t.taskListAllows("tl", subject) + "))"
	if object == "Task" && !d.Admin {
		visible += " AND " + t.taskCRMVisibility(args)
	}
	// The administrator exemption covers CRM object grants only. List
	// privacy also applies through the parent board of a column.
	if board && !d.Admin {
		crm := alias + "." + attr("crmObject")
		visible += " AND (" + crm + " IS NULL OR " + crm + "=ANY(" + addArg(args, t.readableBoardObjects()) + "::text[]))"
	}
	if object == "TaskStage" {
		visible = "EXISTS (SELECT FROM " + objectTable("TaskBoard") + " owner_board WHERE owner_board.id=o." + attr("boardId") + " AND " + visible + ")"
	}
	return visible
}

// The caller may only know one side of a conflict. Report a code without
// identifying a private predecessor, child, assignee or competing board item.
func taskInvalid(code string) error { return &records.FieldError{Object: "Task", Code: code} }

// History contains scalar attributes and logical relation names. During a
// preview the keys are already present but the final values may still be nil.
// Creation and lifecycle changes can affect constraints without a field delta.
func (c *pendingChange) affects(fields ...string) bool {
	if c.Action != "update" {
		return c.Action != "purge"
	}
	for _, key := range fields {
		if _, ok := c.After.Columns[key]; ok {
			return true
		}
		if _, ok := c.After.Links[key]; ok {
			return true
		}
	}
	return false
}

// Each invariant has its own starting points. For example, changing a
// predecessor's end affects its successors, changing its start does not.
type taskScope struct {
	direct, childrenOf, successorsOf, lists, boards, types []string
}

// A parent change can change CRM ownership for an entire branch, including
// rows the editor cannot see. $1 holds direct edits, $2 the changed roots.
func affectedTaskIDs() string {
	return `WITH RECURSIVE branch(id) AS (
		SELECT unnest($2::text[])::uuid
		UNION SELECT child.id FROM ` + objectTable("Task") + ` child JOIN branch b ON child.` + attr("parentTaskId") + `=b.id)
		SELECT id FROM branch UNION ALL SELECT unnest($1::text[])::uuid`
}

func (t *recordTx) validateTaskChanges() error {
	if err := t.validateAssignments(); err != nil {
		return err
	}
	if err := t.validateTaskGraph(false); err != nil {
		return err
	}
	var direct, branches []string
	for id, c := range t.history {
		if c.Object != "Task" || c.Action == "delete" || c.Action == "purge" {
			continue
		}
		if c.affects("parentTask") && c.Action != "create" {
			branches = append(branches, id)
		} else if c.affects("assignee", "list") {
			direct = append(direct, id)
		}
	}
	return t.checkTaskAssignments(direct, branches)
}

// Archive restore also validates the graph, before historical accounts and
// their permissions are installed. It does not make new assignments.
func (t *recordTx) validateTaskGraph(restoring bool) error {
	if err := t.validateTaskStages(); err != nil {
		return err
	}
	var hierarchy, dependencies, schedules []string
	var schedule, parent, pipelineClose, predecessor, destination, assignment, outcome taskScope
	var wipTasks, wipBoards []string
	var needed bool
	for id, c := range t.history {
		include := func(ids *[]string, fields ...string) {
			if c.affects(fields...) {
				*ids = append(*ids, id)
				needed = true
			}
		}
		switch c.Object {
		case "Task":
			if c.Action == "update" && c.affects(bookingSchedule...) {
				schedules = append(schedules, id)
			}
			include(&hierarchy, "parentTask")
			include(&dependencies, "predecessors")
			include(&schedule.direct, "start", "end", "deadline", "milestone", "duration")
			include(&parent.direct, "parentTask", "start", "end", "deadline", "status", "list")
			include(&parent.childrenOf, "start", "end", "deadline", "status", "list")
			if c.closedByPipeline {
				include(&pipelineClose.childrenOf, "status")
			}
			include(&predecessor.direct, "predecessors", "start", "status")
			include(&predecessor.successorsOf, "end", "status")
			include(&destination.direct, "board", "list", "taskType")
			include(&assignment.direct, "list", "assignee")
			include(&outcome.direct, "board", "taskType", "outcome", "status")
			include(&wipTasks, "board", "status", "assignee")
		case "TaskList", "TaskStage":
			for key, valid := range map[string]func(string) bool{"icon": fieldtypes.ValidOptionIcon, "color": fieldtypes.ValidOptionColor} {
				if key == "icon" && c.Object == "TaskStage" {
					continue
				}
				var value string
				if raw := c.After.Columns[key]; len(raw) > 0 && (json.Unmarshal(raw, &value) != nil || !valid(value)) {
					return &records.FieldError{Object: c.Object, Field: key, Code: "invalid_value"}
				}
			}
			if c.Object == "TaskList" {
				include(&destination.lists, "board")
				include(&assignment.lists, "private", "sharingEnabled", "members", "createdBy", "owner")
			}
		case "TaskBoard":
			include(&destination.boards)
			include(&outcome.boards, "requireOutcome")
			include(&wipBoards, "wipLimit", "wipLimitPerAssignee")
		case "TaskType":
			include(&destination.types, "board")
			include(&outcome.types, "requireOutcome")
		}
	}
	if len(schedules) > 0 {
		if err := t.checkBookingSchedules(schedules); err != nil {
			return err
		}
	}
	if !needed {
		return nil
	}

	// Batch only the selected checks. Keep separate index lookups for each
	// direction instead of OR-ing unrelated predicates over all active tasks.
	var batch pgx.Batch
	task := `WITH RECURSIVE task AS NOT MATERIALIZED (
 SELECT x.id,x.` + attr("parentTaskId") + ` parent,x.` + attr("boardId") + ` board,x.` + attr("listId") + ` list,x.` + attr("taskTypeId") + ` typ,x.` + attr("start") + ` starts,x.` + attr("end") + ` ends,
 x.` + attr("deadline") + ` deadline,x.` + attr("duration") + ` duration,x.` + attr("milestone") + ` milestone,x.` + attr("status") + ` state,x.` + attr("outcome") + ` outcome,x.` + attr("assigneeId") + ` assignee
 FROM ` + objectTable("Task") + ` x WHERE ` + activeKeyPredicate("Task", "x") + ` TRUE), `
	edges := edgeTable("Task", "predecessors")
	queue := func(code, sql string, args ...any) {
		batch.Queue(task+sql, args...).QueryRow(func(row pgx.Row) error {
			var invalid bool
			if err := row.Scan(&invalid); err != nil {
				return err
			}
			if invalid {
				return taskInvalid(code)
			}
			return nil
		})
	}
	check := func(s taskScope, code, sql string) {
		var sources []string
		var args []any
		selectFrom := func(column string, ids []string) {
			if len(ids) > 0 {
				sources = append(sources, "SELECT * FROM task WHERE "+column+"=ANY("+addArg(&args, ids)+"::text[]::uuid[])")
			}
		}
		selectFrom("id", s.direct)
		selectFrom("parent", s.childrenOf)
		selectFrom("list", s.lists)
		selectFrom("board", s.boards)
		selectFrom("typ", s.types)
		if len(s.successorsOf) > 0 {
			sources = append(sources, "SELECT x.* FROM "+edges+" e JOIN task x ON x.id=e.source_id WHERE e.target_id=ANY("+addArg(&args, s.successorsOf)+"::text[]::uuid[])")
		}
		if len(sources) > 0 {
			queue(code, "affected AS ("+strings.Join(sources, " UNION ALL ")+") "+sql, args...)
		}
	}
	// Walk scheduling inputs: a parent needs its children and a successor
	// needs its predecessors. Seed only changed links. The lateral branches
	// can use the parent and source indexes independently. UNION visits each
	// (origin, member) once even for diamonds, parallel edges and cycles.
	if len(hierarchy)+len(dependencies) > 0 {
		queue("task_cycle", `paths(origin,member) AS (
 (SELECT parent,id FROM task WHERE id=ANY($1::text[]::uuid[]) AND parent IS NOT NULL
  UNION ALL
  SELECT x.id,e.target_id FROM task x JOIN `+edges+` e ON e.source_id=x.id WHERE x.id=ANY($2::text[]::uuid[]))
 UNION
 SELECT p.origin,input.id FROM paths p JOIN task x ON x.id=p.member
 CROSS JOIN LATERAL (
   SELECT c.id FROM task c WHERE c.parent=x.id
   UNION ALL SELECT e.target_id FROM `+edges+` e WHERE e.source_id=x.id
 ) input)
 SELECT EXISTS(SELECT FROM paths WHERE origin=member)`, hierarchy, dependencies)
	}
	check(schedule, "task_schedule", `SELECT EXISTS(SELECT FROM affected WHERE starts>ends OR ends>deadline OR starts>deadline
 OR starts=ends AND milestone IS NOT TRUE
 OR milestone AND (starts IS NULL OR ends IS DISTINCT FROM starts)
 OR duration IS NOT NULL AND (starts IS NULL OR ends IS NULL OR extract(epoch FROM ends-starts)<>duration))`)
	// CRM transitions need a precise refusal without revealing private children.
	// Ordinary task commands keep the existing task_parent contract.
	const openChild = `p.state IN ('completed','cancelled') AND x.state NOT IN ('completed','cancelled')`
	check(pipelineClose, "task_open_subtasks", `SELECT EXISTS(SELECT FROM affected x JOIN task p ON p.id=x.parent WHERE `+openChild+`)`)
	check(parent, "task_parent", `SELECT EXISTS(SELECT FROM affected x LEFT JOIN task p ON p.id=x.parent
 WHERE x.parent IS NOT NULL AND (p.id IS NULL OR x.list IS DISTINCT FROM p.list
 OR x.starts<p.starts OR x.starts>p.ends OR x.ends<p.starts OR x.ends>p.ends
 OR x.deadline<p.starts OR x.deadline>p.deadline OR x.ends>p.deadline OR x.starts>p.deadline
 OR `+openChild+`))`)
	check(predecessor, "task_dependency", `SELECT EXISTS(SELECT FROM affected x JOIN `+edges+` e ON x.id=e.source_id LEFT JOIN task p ON p.id=e.target_id
 WHERE p.id IS NULL OR x.starts<p.ends OR x.state IN ('in_progress','completed') AND p.state NOT IN ('completed','cancelled'))`)
	boardScope := "l." + attr("boardId") + " IS NOT NULL AND x.board<>l." + attr("boardId")
	if t.hasBoardOwners() {
		owner := "b." + attr("listId")
		boardScope += " OR (x.board IS DISTINCT FROM l." + attr("boardId") + " AND " + pinnedTaskBoard("x.board") + ")"
		boardScope = "(" + owner + " IS NOT NULL AND " + owner + " IS DISTINCT FROM x.list) OR (" + owner + " IS NULL AND (" + boardScope + "))"
	}
	// A type can require a board even when list membership is optional.
	// Retain unplaced legacy records during import until a new placement.
	typeMismatch := "x.board IS DISTINCT FROM y." + attr("boardId")
	if restoring {
		typeMismatch = "x.board IS NOT NULL AND " + typeMismatch
	}
	check(destination, "task_destination", `SELECT EXISTS(SELECT FROM affected x
 LEFT JOIN `+objectTable("TaskList")+` l ON `+activeKeyPredicate("TaskList", "l")+` l.id=x.list
 LEFT JOIN `+objectTable("TaskBoard")+` b ON `+activeKeyPredicate("TaskBoard", "b")+` b.id=x.board
 LEFT JOIN `+objectTable("TaskType")+` y ON `+activeKeyPredicate("TaskType", "y")+` y.id=x.typ
 WHERE (x.list IS NOT NULL AND l.id IS NULL) OR (x.typ IS NOT NULL AND y.id IS NULL)
 OR (x.board IS NOT NULL AND b.id IS NULL) OR (`+boardScope+`)
 OR (y.`+attr("boardId")+` IS NOT NULL AND `+typeMismatch+`))`)
	check(assignment, "task_assignment", `SELECT EXISTS(SELECT FROM affected x JOIN `+objectTable("TaskList")+` l ON l.id=x.list
 WHERE x.assignee IS NOT NULL AND NOT `+t.taskListAllows("l", "x.assignee")+`)`)
	check(outcome, "task_outcome", `SELECT EXISTS(SELECT FROM affected x
 LEFT JOIN `+objectTable("TaskBoard")+` b ON b.id=x.board
 LEFT JOIN `+objectTable("TaskType")+` y ON y.id=x.typ
 WHERE x.state='completed' AND (y.`+attr("requireOutcome")+` OR b.`+attr("requireOutcome")+`) AND coalesce(btrim(x.outcome),'')='')`)
	if len(wipTasks)+len(wipBoards) > 0 {
		// Moving away can only release capacity. Lock limited destinations in
		// a stable order. Serializable isolation still protects stale snapshots.
		individual := "NULL::bigint"
		if _, ok := t.defs.Objects["TaskBoard"].Fields["wipLimitPerAssignee"]; ok {
			individual = "b." + attr("wipLimitPerAssignee")
		}
		queue("task_wip", `limits AS (
   SELECT b.id,b.`+attr("wipLimit")+` wip, `+individual+` per_assignee FROM `+objectTable("TaskBoard")+` b
   WHERE `+activeKeyPredicate("TaskBoard", "b")+` (b.`+attr("wipLimit")+` IS NOT NULL OR `+individual+` IS NOT NULL) AND b.id IN (
    SELECT board FROM task WHERE id=ANY($1::text[]::uuid[]) AND state='in_progress'
    UNION SELECT unnest($2::text[])::uuid)
   ORDER BY b.id FOR NO KEY UPDATE)
   SELECT EXISTS(SELECT FROM limits
    WHERE (wip IS NOT NULL AND wip<(SELECT count(*) FROM task x WHERE x.board=limits.id AND x.state='in_progress'))
       OR (per_assignee IS NOT NULL AND EXISTS(SELECT FROM task x
           WHERE x.board=limits.id AND x.state='in_progress' AND x.assignee IS NOT NULL
           GROUP BY x.assignee HAVING count(*)>limits.per_assignee)))`, wipTasks, wipBoards)
	}
	return t.SendBatch(t.ctx, &batch).Close()
}
