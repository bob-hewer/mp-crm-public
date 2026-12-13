package postgres

import (
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Every graph writer and the booking service take this transaction lock.
// Serializable transactions additionally detect decisions made against an
// older snapshot, for example two writers taking the last place on a board.
func (t *recordTx) lockTasks() error {
	_, err := t.Exec(t.ctx, "SELECT pg_catalog.pg_advisory_xact_lock(827153,16)")
	return err
}

func taskPrivateObject(object string) bool { return object == "Task" || object == "TaskList" }

// A list can narrow the ordinary row mask but never expand it. Apply this
// before pagination, aggregates and link hydration, including API users.
func (t *recordTx) taskVisibility(object string, d metadata.RecordAccess, args *[]any) string {
	if !taskPrivateObject(object) || d.Admin {
		return "TRUE"
	}
	subject := addArg(args, t.actor.SubjectID) + "::uuid"
	allowed := func(list string) string {
		return "(" + list + "." + attr("private") + " IS NOT TRUE OR " + list + "." + attr("createdById") + "=" + subject + " OR EXISTS(SELECT FROM " + edgeTable("TaskList", "members") + " tm WHERE tm.source_id=" + list + ".id AND tm.target_id=" + subject + "))"
	}
	if object == "TaskList" {
		return allowed("o")
	}
	list := "o." + attr("listId")
	return "(" + list + " IS NULL OR EXISTS (SELECT FROM " + objectTable("TaskList") + " tl WHERE tl.id=" + list + " AND " + allowed("tl") + "))"
}

// The caller may only know one side of a conflict. Report a code without
// identifying a private predecessor, child, assignee or competing board item.
func taskInvalid(code string) error { return &records.FieldError{Object: "Task", Code: code} }

func (t *recordTx) validateTaskChanges() error {
	var ids []string
	for id, change := range t.history {
		switch change.Object {
		case "Task", "TaskList", "TaskBoard", "TaskType":
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	if err := t.lockTasks(); err != nil {
		return err
	}
	var code string
	if err := t.QueryRow(t.ctx, taskConstraints(), ids).Scan(&code); err != nil {
		return err
	}
	if code != "" {
		return taskInvalid(code)
	}
	return nil
}

// Validate final rows rather than a sequence of edit deltas. Only touched
// endpoints, their direct dependants and the ancestor paths are examined.
// UNION (without ALL) terminates even when the candidate contains a cycle.
func taskConstraints() string {
	return `WITH RECURSIVE changed(id) AS (SELECT unnest($1::text[])::uuid),
 task AS NOT MATERIALIZED (
 SELECT x.id,x.` + attr("parentTaskId") + ` parent,x.` + attr("boardId") + ` board,x.` + attr("listId") + ` list,x.` + attr("taskTypeId") + ` typ,x.` + attr("start") + ` starts,x.` + attr("end") + ` ends,
 x.` + attr("deadline") + ` deadline,x.` + attr("duration") + ` duration,x.` + attr("milestone") + ` milestone,x.` + attr("status") + ` state,x.` + attr("outcome") + ` outcome,x.` + attr("assigneeId") + ` assignee
 FROM ` + objectTable("Task") + ` x WHERE ` + activeKeyPredicate("Task", "x") + ` TRUE),
 affected AS (
 SELECT x.* FROM task x WHERE x.id IN (SELECT id FROM changed)
 OR x.parent IN (SELECT id FROM changed) OR x.list IN (SELECT id FROM changed)
 OR x.board IN (SELECT id FROM changed) OR x.typ IN (SELECT id FROM changed)
 OR x.id IN (SELECT source_id FROM ` + edgeTable("Task", "predecessors") + ` WHERE target_id IN (SELECT id FROM changed))),
 edges AS NOT MATERIALIZED (
 SELECT id source_id,parent target_id,'parent' kind FROM task WHERE parent IS NOT NULL
 UNION ALL SELECT e.source_id,e.target_id,'dependency' FROM ` + edgeTable("Task", "predecessors") + ` e JOIN task x ON x.id=e.source_id),
 paths(origin,member,kind) AS (
 SELECT e.source_id,e.target_id,e.kind FROM edges e JOIN changed c ON c.id=e.source_id
 UNION SELECT p.origin,e.target_id,p.kind FROM paths p JOIN edges e ON e.source_id=p.member AND e.kind=p.kind),
 checks AS (
 SELECT x.*,p.id parent_id,p.starts pstart,p.ends pend,p.deadline pdue,p.list plist,p.state pstate,
 l.id list_id,l.` + attr("boardId") + ` list_board,l.` + attr("private") + ` private,l.` + attr("createdById") + ` owner,
 b.id board_id,b.` + attr("requireOutcome") + ` board_outcome,b.` + attr("wipLimit") + ` wip,
 y.id type_id,y.` + attr("requireOutcome") + ` type_outcome,y.` + attr("boardId") + ` type_board
 FROM affected x LEFT JOIN task p ON p.id=x.parent
 LEFT JOIN ` + objectTable("TaskList") + ` l ON ` + activeKeyPredicate("TaskList", "l") + ` l.id=x.list
 LEFT JOIN ` + objectTable("TaskBoard") + ` b ON ` + activeKeyPredicate("TaskBoard", "b") + ` b.id=x.board
 LEFT JOIN ` + objectTable("TaskType") + ` y ON ` + activeKeyPredicate("TaskType", "y") + ` y.id=x.typ)
 SELECT CASE
 WHEN EXISTS(SELECT FROM paths WHERE origin=member) THEN 'task_cycle'
 WHEN EXISTS(SELECT FROM checks WHERE starts>ends OR ends>deadline OR starts>deadline
 OR starts=ends AND milestone IS NOT TRUE
 OR milestone AND (starts IS NULL OR ends IS DISTINCT FROM starts)
 OR duration IS NOT NULL AND (starts IS NULL OR ends IS NULL OR extract(epoch FROM ends-starts)<>duration))
 THEN 'task_schedule'
 WHEN EXISTS(SELECT FROM checks WHERE parent IS NOT NULL AND (parent_id IS NULL OR list IS DISTINCT FROM plist
 OR starts<pstart OR starts>pend OR ends<pstart OR ends>pend
 OR deadline<pstart OR deadline>pdue OR ends>pdue OR starts>pdue
 OR pstate IN ('completed','cancelled') AND state NOT IN ('completed','cancelled'))) THEN 'task_parent'
 WHEN EXISTS(SELECT FROM affected x JOIN ` + edgeTable("Task", "predecessors") + ` e ON x.id=e.source_id LEFT JOIN task p ON p.id=e.target_id
 WHERE p.id IS NULL OR x.starts<p.ends OR x.state IN ('in_progress','completed') AND p.state NOT IN ('completed','cancelled'))
 THEN 'task_dependency'
 WHEN EXISTS(SELECT FROM checks WHERE (list IS NOT NULL AND list_id IS NULL) OR (typ IS NOT NULL AND type_id IS NULL)
 OR (board IS NOT NULL AND board_id IS NULL) OR (list_board IS NOT NULL AND board IS DISTINCT FROM list_board)
 OR (type_board IS NOT NULL AND board IS DISTINCT FROM type_board)) THEN 'task_destination'
 WHEN EXISTS(SELECT FROM checks x WHERE private AND assignee IS NOT NULL AND assignee<>owner
 AND NOT EXISTS(SELECT FROM ` + edgeTable("TaskList", "members") + ` m WHERE m.source_id=x.list AND m.target_id=x.assignee)) THEN 'task_assignment'
 WHEN EXISTS(SELECT FROM checks WHERE state='completed' AND (type_outcome OR board_outcome)
 AND coalesce(btrim(outcome),'')='') THEN 'task_outcome'
 WHEN EXISTS(SELECT FROM (SELECT DISTINCT board,wip FROM checks WHERE wip IS NOT NULL) limits
 WHERE wip<(SELECT count(*) FROM task x WHERE x.board=limits.board AND x.state='in_progress')) THEN 'task_wip'
 ELSE '' END`
}
