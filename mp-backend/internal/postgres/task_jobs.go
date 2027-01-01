package postgres

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
	"mpcrm/internal/core/workflows"
)

const TaskJobKind = "task_timer"

type taskTicket struct {
	ID, KeyID, Kind string
	Revision        int64
}

var taskScheduleFields = []string{"assignee", "status", "start", "end", "deadline", "repeat", "repeatEvery", "repeatZone", "repeatWeekdays", "repeatNth", "afterCompletion", "repeatUntil", "reminderMinutes", "reminderOffsets"}

type taskSchedule struct {
	id, assignee, status         string
	restoring                    bool
	repeatActor                  string
	start, end, deadline, anchor *time.Time
	reminder                     *int
	offsets                      []string
	pendingReminder              *time.Time
	afterCompletion, advanced    bool
	successor                    bool
	repeat                       tasks.Repeat
	version                      int64
}

func (s taskSchedule) base() *time.Time {
	if s.start != nil {
		return s.start
	}
	if s.deadline != nil {
		return s.deadline
	}
	return s.end
}

func fixedReminder(raw string) bool {
	return strings.HasPrefix(raw, "at:") || strings.HasPrefix(raw, "day:")
}

type taskAlarms struct {
	next           *time.Time
	notify, digest bool
}

// The durable cursor represents one instant, even if a relative and a
// fixed alarm happen to coincide after rescheduling. A digest at that
// instant still has its own delivery channel.
func (s taskSchedule) alarms(after time.Time) (taskAlarms, error) {
	var result taskAlarms
	base := s.base()
	seen := make(map[string]bool, len(s.offsets)+1)
	consider := func(due time.Time, digest bool) {
		if due.Equal(after) {
			if digest {
				result.digest = true
			} else {
				result.notify = true
			}
		}
		if due.After(after) && (result.next == nil || due.Before(*result.next)) {
			result.next = &due
		}
	}
	if s.reminder != nil {
		seen[strconv.Itoa(*s.reminder)] = true
		if base != nil {
			consider(base.Add(-time.Duration(*s.reminder)*time.Minute), false)
		}
	}
	for i, raw := range s.offsets {
		invalid := func() error {
			return &records.FieldError{Object: "Task", Field: "reminderOffsets", Path: "/reminderOffsets/" + strconv.Itoa(i), Code: "invalid_value"}
		}
		if seen[raw] {
			return result, invalid()
		}
		seen[raw] = true
		if day, ok := strings.CutPrefix(raw, "day:"); ok {
			date, err := time.Parse(time.DateOnly, day)
			if err != nil || date.Year() < 1 {
				return result, invalid()
			}
			consider(date.Add(8*time.Hour), true)
			continue
		}
		if stamp, ok := strings.CutPrefix(raw, "at:"); ok {
			const layout = "2006-01-02T15:04:00Z"
			at, err := time.Parse(layout, stamp)
			if err != nil || at.Year() < 1 || at.Format(layout) != stamp {
				return result, invalid()
			}
			consider(at, false)
			continue
		}
		minutes, err := strconv.Atoi(raw)
		if err != nil || minutes < 0 || minutes > 525600 || strconv.Itoa(minutes) != raw {
			return result, invalid()
		}
		if s.reminder == nil {
			return result, &records.FieldError{Object: "Task", Field: "reminderMinutes", Code: "required"}
		}
		if base != nil {
			consider(base.Add(-time.Duration(minutes)*time.Minute), false)
		}
	}
	return result, nil
}

// Editing an active schedule should neither replay delivered reminders nor
// lose the queue's overdue next step. Relative-only schedules restart
// with a new anchor or assignee. When fixed dates share the cursor, never
// wind it back via a moved offset and replay a delivered fixed instant.
func (s taskSchedule) reminderCutoff(c *pendingChange, now time.Time) time.Time {
	if s.restoring {
		return now
	}
	old, edited := c.Before.Columns["reminderMinutes"]
	restart := edited && len(old) == 0 || matchesTaskEvent(c, []string{"task_assigned", "task_reopened"}) ||
		c.affects("start") || s.start == nil && (c.affects("deadline") || s.deadline == nil && c.affects("end"))
	if c.Action != "update" || restart && !slices.ContainsFunc(s.offsets, fixedReminder) {
		return time.Time{}
	}
	if s.pendingReminder != nil && !s.pendingReminder.After(now) {
		return s.pendingReminder.Add(-time.Microsecond)
	}
	return now
}

func (t *recordTx) scheduleTasks(preview bool) error {
	return t.scheduleTaskChanges(preview, nil)
}

// A non-nil actor map marks a restore. Imported tasks never announce an
// assignment, replay a past alarm or generate a new daily digest.
func (t *recordTx) scheduleTaskChanges(preview bool, restoredActors map[string]string) error {
	for _, id := range sortedKeys(t.history) {
		c := t.history[id]
		if c.Object != "Task" || c.Action == "purge" {
			continue
		}
		if c.Action == "delete" {
			if preview {
				continue
			}
			if _, err := t.Exec(t.ctx, "UPDATE "+taskState+" SET next_at=NULL, reminder_at=NULL, generation=-generation WHERE id=$1", id); err != nil {
				return err
			}
			continue
		}
		if !c.affects(taskScheduleFields...) {
			continue
		}
		var s taskSchedule
		s.id = id
		s.restoring, s.repeatActor = restoredActors != nil, restoredActors[id]
		err := t.QueryRow(t.ctx, `SELECT l.version,coalesce(o.`+attr("assigneeId")+`::text,''),o.`+attr("status")+`,
 o.`+attr("start")+`,o.`+attr("end")+`,o.`+attr("deadline")+`,o.`+attr("reminderMinutes")+`,o.`+attr("reminderOffsets")+`,s.reminder_at,
 coalesce(o.`+attr("repeat")+`,''),coalesce(o.`+attr("repeatEvery")+`,1),coalesce(o.`+attr("repeatZone")+`,''),
 o.`+attr("repeatWeekdays")+`,coalesce(o.`+attr("repeatNth")+`,0),o.`+attr("repeatUntil")+`,
 coalesce(o.`+attr("afterCompletion")+`,false),s.anchor_at,coalesce(s.advanced,false),coalesce(s.ordinal>0,false)
 FROM `+objectTable("Task")+` o JOIN `+lifecycle+` l USING(id) LEFT JOIN `+taskState+` s USING(id)
 WHERE o.id=$1 AND l.deleted_at IS NULL`, id).Scan(&s.version, &s.assignee, &s.status, &s.start, &s.end, &s.deadline, &s.reminder, &s.offsets, &s.pendingReminder, &s.repeat.Unit, &s.repeat.Every, &s.repeat.Zone, &s.repeat.Weekdays, &s.repeat.Nth, &s.repeat.Until, &s.afterCompletion, &s.anchor, &s.advanced, &s.successor)
		if err != nil {
			return err
		}
		if err = t.setTaskSchedule(s, c, preview); err != nil {
			return err
		}
	}
	return nil
}

func (t *recordTx) setTaskSchedule(s taskSchedule, c *pendingChange, preview bool) error {
	var next time.Time
	alarms, err := s.alarms(s.reminderCutoff(c, t.evaluationTime))
	remind := alarms.next
	if err != nil {
		return err
	}
	base := s.base()
	if base == nil && (s.repeat.Unit != "" || s.reminder != nil) {
		// A successor waiting for capacity can retain its series without
		// inventing a deadline. Validate edits but arm no timer until booked.
		if !s.successor || s.anchor == nil || s.repeat.Unit == "" || s.advanced ||
			c.Action == "update" && c.affects("start", "end", "deadline") {
			return taskInvalid("task_schedule")
		}
		if _, err := s.repeat.Next(*s.anchor, *s.anchor); err != nil {
			return taskInvalid("task_recurrence")
		}
	}
	if base != nil && s.repeat.Unit != "" {
		last := *base
		if s.afterCompletion && s.status == "completed" {
			// A reminder or assignment edit cannot move an occurrence
			// anchored to a previous completion.
			if s.anchor == nil || matchesTaskEvent(c, []string{"task_completed"}) || string(c.After.Columns["afterCompletion"]) == "true" && string(c.Before.Columns["afterCompletion"]) != "true" {
				s.anchor = &t.evaluationTime
			}
			last = *s.anchor
		} else if s.anchor == nil || c.Action == "update" && (taskAnchorChanged(c) || matchesTaskEvent(c, []string{"task_reopened"})) {
			s.anchor = base
		}
		candidate, err := s.repeat.Next(*s.anchor, last)
		if err != nil {
			return taskInvalid("task_recurrence")
		}
		if !s.advanced && s.status != "cancelled" && (!s.afterCompletion || s.status == "completed") {
			next = candidate
		}
	}
	if s.assignee == "" || s.status == "cancelled" || s.status == "completed" {
		remind = nil
	}
	if preview {
		return nil
	}
	if s.restoring && (!next.After(t.evaluationTime) || s.repeatActor == "") {
		next = time.Time{}
	}
	optional := func(v time.Time) *time.Time {
		if v.IsZero() {
			return nil
		}
		return &v
	}
	if _, err := t.Exec(t.ctx, `INSERT INTO `+taskState+` AS old(id,assignee,generation,series,ordinal,anchor_at,next_at,reminder_at)
 VALUES($1,nullif($2,'')::uuid,$3,$1,0,$4,$5,$6)
 ON CONFLICT(id) DO UPDATE SET assignee=excluded.assignee,
 seen_at=CASE WHEN old.assignee IS NOT DISTINCT FROM excluded.assignee THEN old.seen_at END,
 generation=excluded.generation,anchor_at=excluded.anchor_at,next_at=excluded.next_at,reminder_at=excluded.reminder_at`,
		s.id, s.assignee, s.version, s.anchor, optional(next), remind); err != nil {
		return err
	}
	if !s.restoring && matchesTaskEvent(c, []string{"task_assigned"}) && s.assignee != "" {
		if err := t.deliverNotification(records.Ref{Object: "Task", ID: s.id}, s.assignee, "", records.TaskAssignment); err != nil {
			return err
		}
	}
	type timer struct {
		kind string
		due  time.Time
	}
	// next_at is the successor's calendar anchor, not the time to create
	// it. Finish the current occurrence first, independent of its alarms.
	var repeatDue time.Time
	if !next.IsZero() {
		repeatDue = *cmp.Or(s.deadline, s.end, s.start)
		if s.status == "completed" {
			repeatDue = t.evaluationTime
		}
	}
	times := []timer{{"repeat", repeatDue}}
	if remind != nil {
		times = append(times, timer{"reminder", *remind})
	}
	if !s.restoring && s.deadline != nil && s.assignee != "" && s.status != "completed" && s.status != "cancelled" {
		due := s.deadline.UTC().Truncate(24 * time.Hour).Add(8 * time.Hour)
		times = append(times, timer{"digest", due})
	}
	for _, v := range times {
		if v.due.IsZero() {
			continue
		}
		raw, err := json.Marshal(taskTicket{s.id, t.actor.KeyID, v.kind, s.version})
		if err != nil {
			return err
		}
		actor := t.actor.SubjectID
		if s.restoring {
			actor = s.assignee
			if v.kind == "repeat" {
				actor = s.repeatActor
			}
		}
		if _, err = EnqueueJobTx(t.ctx, t.Tx, jobs.Request{Group: workflows.Group, Kind: TaskJobKind, SubjectID: actor, Payload: raw, NotBefore: v.due, DedupKey: fmt.Sprintf("%s:%d:%s", s.id, s.version, v.kind)}); err != nil {
			return err
		}
	}
	return nil
}

func taskAnchorChanged(c *pendingChange) bool {
	for _, field := range []string{"start", "deadline", "end", "repeat", "repeatZone", "repeatWeekdays", "repeatNth", "repeatEvery", "afterCompletion"} {
		if value, ok := c.After.Columns[field]; ok && string(value) != string(c.Before.Columns[field]) {
			return true
		}
	}
	return false
}

// A schedule revision and the queue lease are both checked in the same
// transaction as the new graph, notification and completion receipt.
func (r *RecordRepository) RunTaskJob(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	var ticket taskTicket
	if j.Kind != TaskJobKind || j.Group != workflows.Group || json.Unmarshal(j.Payload, &ticket) != nil || !records.ValidID(ticket.ID) || ticket.Revision < 1 {
		return jobs.Step{}, jobs.ErrPermanent
	}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	p := workflowActor(j.SubjectID, ticket.KeyID)
	var step jobs.Step
	err := r.runMutation(ctx, p, "Task", func(t *recordTx) error {
		if err := reserveJobFinish(ctx, t.Tx, j); err != nil {
			return err
		}
		step = jobs.Step{Done: true, Processed: 1}
		if err := t.runTaskTicket(ticket, &step); err != nil {
			return err
		}
		return finishReservedJobTx(ctx, t.Tx, j, step)
	})
	if err != nil {
		return jobs.Step{}, err
	}
	step.Committed = true
	return step, nil
}

func (t *recordTx) runTaskTicket(ticket taskTicket, step *jobs.Step) error {
	var recipient string
	var next, reminder *time.Time
	err := t.QueryRow(t.ctx, `SELECT coalesce(assignee::text,''),next_at,reminder_at FROM `+taskState+`
 WHERE id=$1 AND generation=$2 FOR UPDATE`, ticket.ID, ticket.Revision).Scan(&recipient, &next, &reminder)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	ref := records.Ref{Object: "Task", ID: ticket.ID}
	var digestAt *time.Time
	switch ticket.Kind {
	case "repeat":
		if next == nil {
			return nil
		}
		return t.repeatTask(ref, *next)
	case "reminder":
		if reminder == nil || recipient == "" {
			return nil
		}
		// The same leased job wakes up for the next offset. Advance from
		// the scheduled time, even when a worker caught up after downtime.
		var s taskSchedule
		if err = t.QueryRow(t.ctx, `SELECT `+attr("start")+`,`+attr("deadline")+`,`+attr("end")+`,
 `+attr("reminderMinutes")+`,`+attr("reminderOffsets")+` FROM `+objectTable("Task")+` WHERE id=$1`, ref.ID).
			Scan(&s.start, &s.deadline, &s.end, &s.reminder, &s.offsets); err != nil {
			return err
		}
		alarms, err := s.alarms(*reminder)
		due := alarms.next
		if err != nil {
			return err
		}
		if due != nil {
			step.Done, step.NotBefore = false, *due
		}
		if _, err = t.Exec(t.ctx, "UPDATE "+taskState+" SET reminder_at=$2 WHERE id=$1", ref.ID, due); err != nil {
			return err
		}
		if alarms.notify {
			if err := t.deliverNotification(ref, recipient, "", records.TaskReminder); err != nil {
				return err
			}
		}
		if !alarms.digest {
			return nil
		}
		digestAt = reminder
	case "digest":
		if recipient == "" {
			return nil
		}
		// Queued tickets have no date and retries can change their due time.
		// The locked schedule generation still identifies the original deadline.
		if err := t.QueryRow(t.ctx, "SELECT "+attr("deadline")+" FROM "+objectTable("Task")+" WHERE id=$1", ref.ID).Scan(&digestAt); err != nil {
			return err
		}
	default:
		return jobs.ErrPermanent
	}
	// The inbox opens today's list. A late job must not claim today's signal.
	if digestAt == nil || digestAt.UTC().Format(time.DateOnly) != t.evaluationTime.UTC().Format(time.DateOnly) {
		return nil
	}
	return t.deliverNotification(ref, recipient, "", records.TaskDigest)
}

func (t *recordTx) repeatTask(ref records.Ref, next time.Time) error {
	row, err := t.read(ref)
	if err != nil {
		return err
	}
	values, err := t.repeatTemplate(row)
	if err != nil {
		return err
	}
	var shift time.Duration
	var period planning.Interval
	for _, field := range []string{"start", "deadline", "end"} {
		if row.Values[field] == nil {
			continue
		}
		raw, _ := row.Values[field].(string)
		previous, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil {
			return records.ErrInvalid
		}
		if shift == 0 {
			shift = next.Sub(previous)
		}
		instant := previous.Add(shift).UTC()
		values[field] = instant.Format(time.RFC3339Nano)
		switch field {
		case "start":
			period.Start = instant
		case "end":
			period.End = instant
		}
	}
	if shift == 0 {
		return records.ErrForbidden
	}
	board, _ := row.Values["boardId"].(string)
	cmd, err := t.boardReservation(board, row.ID, period)
	if err != nil {
		return err
	}
	pinned := RecordRepository{transaction: t}
	backlog := false
	if cmd != nil {
		query := planning.Availability{Interval: period, DurationSeconds: int64(period.End.Sub(period.Start) / time.Second)}
		for _, a := range cmd.Allocations {
			query.Requirements = append(query.Requirements, planning.Requirement{ResourceID: a.ResourceID, Quantity: a.Quantity})
		}
		free, err := pinned.Availability(t.ctx, t.actor, query)
		if err != nil {
			return err
		}
		// Only a genuine calendar miss sends the task to the backlog.
		// Permission, validation and storage failures abort the whole job.
		if len(free) == 0 {
			backlog = true
			cmd = nil
		}
	}
	id := records.NewID()
	candidate, err := records.CommandGraph(t.cat, records.Node{Object: "Task", ID: id, Values: values}, nil)
	if err != nil {
		return err
	}
	if _, err = t.persistGraph(candidate); err != nil {
		return err
	}
	t.history[id].bookingBacklog = backlog
	if cmd != nil {
		cmd.TaskID = id
		cmd.TaskVersion, err = t.recordVersion(records.Ref{Object: "Task", ID: id}, false)
		if err != nil {
			return err
		}
		if _, err = pinned.Reserve(t.ctx, t.actor, *cmd); err != nil {
			return err
		}
	}
	// Seed the next ordinal before history schedules the new record.
	_, err = t.Exec(t.ctx, `WITH prior AS (UPDATE `+taskState+` SET advanced=true,next_at=NULL
 WHERE id=$1 AND NOT advanced RETURNING series,ordinal,anchor_at)
 INSERT INTO `+taskState+`(id,generation,series,ordinal,anchor_at)
 SELECT $2,0,series,ordinal+1,anchor_at FROM prior`, ref.ID, id)
	if err != nil {
		return err
	}
	return t.copyTaskContexts(ref.ID, id)
}

// Missing projected attributes may be masked by a new role or a target's
// ACL. In particular dropping a private list could make the successor public.
// Confirm that missing values are actually empty without reading their content.
func (t *recordTx) repeatTemplate(row records.Row) (map[string]any, error) {
	values := map[string]any{}
	var empty []string
	for _, field := range []string{"name", "description", "priority", "boardId", "listId", "taskTypeId", "parentTaskId", "assigneeId", "start", "deadline", "end", "duration", "allDay", "milestone", "reminderMinutes", "repeat", "repeatEvery", "repeatWeekdays", "repeatZone", "repeatNth", "repeatUntil", "afterCompletion"} {
		if v, present := row.Values[field]; v != nil {
			values[field] = v
		} else if !present || strings.HasSuffix(field, "Id") {
			empty = append(empty, attr(field)+" IS NULL")
		}
	}
	if values["repeat"] == nil || values["name"] == nil {
		return nil, records.ErrForbidden
	}
	// Cleared reminder collections are safe to omit when a permission
	// change masks the field. Never silently drop actual reminders.
	if offsets, visible := row.Values["reminderOffsets"].([]any); !visible {
		column := attr("reminderOffsets")
		empty = append(empty, "("+column+" IS NULL OR "+column+"='[]'::jsonb)")
	} else {
		// A fixed day or instant belongs to this occurrence only.
		var relative []any
		for _, value := range offsets {
			if raw, ok := value.(string); ok && !fixedReminder(raw) {
				relative = append(relative, raw)
			}
		}
		if len(relative) != 0 {
			values["reminderOffsets"] = relative
		}
	}
	// A new occurrence uses the default if the old priority was retired.
	if priority, ok := values["priority"].(string); ok {
		if id := t.cat.OptionSource("Task", "priority"); id != "" && !t.defs.OptionCatalogs[id].HasActiveOption(priority) {
			delete(values, "priority")
		}
	}
	// Copy only the system multi_enum keys. A masked collection is safe
	// to omit only when it was never assigned or was explicitly cleared.
	if key := t.cat.TagField("Task"); key != "" {
		if selected, visible := row.Values[key].([]any); !visible {
			column := attr(key)
			empty = append(empty, "("+column+" IS NULL OR "+column+"='[]'::jsonb)")
		} else if len(selected) != 0 {
			// A successor is a new record. Only active keys may be assigned,
			// even when the previous task still retains a deleted tag.
			list, err := t.tagCatalog()
			if err != nil {
				return nil, err
			}
			active := activeTags(list)
			var carried []any
			for _, value := range selected {
				if tag, ok := value.(string); ok && active[tag] {
					carried = append(carried, tag)
				}
			}
			if len(carried) > 0 {
				values[key] = carried
			}
		}
	}
	if len(empty) > 0 {
		var complete bool
		if err := t.QueryRow(t.ctx, "SELECT "+strings.Join(empty, " AND ")+" FROM "+objectTable("Task")+" WHERE id=$1", row.ID).Scan(&complete); err != nil {
			return nil, err
		}
		if !complete {
			return nil, records.ErrForbidden
		}
	}
	return values, nil
}

func (t *recordTx) copyTaskContexts(from, to string) error {
	// The copied parent already supplies an inherited CRM context. Never
	// turn a protected tree into a set of independently editable links.
	current, err := t.taskContextLink(to)
	if err != nil || current.target.ID != "" || current.imported != "" {
		return err
	}
	source, err := t.taskContextLink(from)
	if err != nil || !source.active {
		return err
	}
	if !source.visiblePath {
		return records.ErrForbidden
	}
	if err = t.checkTaskContextUpdate(records.Ref{Object: "Task", ID: to}); err != nil {
		return err
	}
	// A root or an explicit CRM placement contributes only its selected
	// context, even when an old import left additional rows in the table.
	targets := []records.Ref{source.target}
	if !source.owner && source.imported == "" {
		rows, err := t.Query(t.ctx, `SELECT i.object_key,i.id::text FROM `+taskContexts+` c
 JOIN `+accountIdentities+` i ON i.id=c.context_id JOIN `+lifecycle+` l ON l.id=i.id
 WHERE c.task_id=$1 AND NOT c.crm_root AND l.deleted_at IS NULL ORDER BY i.object_key,i.id`, from)
		if err != nil {
			return err
		}
		targets, err = pgx.CollectRows(rows, pgx.RowToStructByPos[records.Ref])
		if err != nil {
			return err
		}
	}
	// Do not use the caller's paged projection: it would silently lose
	// active links if the scheduling actor's permissions changed.
	ids := make([]string, len(targets))
	for i, target := range targets {
		if err = t.taskContextAccess(target, true); err != nil {
			return err
		}
		ids[i] = target.ID
	}
	_, err = t.Exec(t.ctx, "INSERT INTO "+taskContexts+" (task_id,context_id) SELECT $1,unnest($2::text[]::uuid[])", to, ids)
	return err
}
