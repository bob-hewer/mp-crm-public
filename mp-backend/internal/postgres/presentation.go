package postgres

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
)

var _ presentation.Repository = (*RecordRepository)(nil)

// The ACL revision, change head, counts and projections all belong to one
// serializable snapshot. Include readable linked inputs resolved by the plan,
// never a hidden computation's private dependencies.
func (t *recordTx) presentationScope() (presentation.Scope, error) {
	acl, err := recordACLRevision(t.ctx, t.Tx)
	if err != nil {
		return presentation.Scope{}, err
	}
	scope := presentation.Scope{Revision: t.cat.Digest(), ACL: acl}
	// Freeze the direct reads first. A failed dependency check can populate
	// the permission cache before reaching a hidden attribute.
	objects := map[string]bool{}
	for key, allowed := range t.permissions {
		if allowed && key[1] == "read" {
			objects[key[0]] = true
		}
	}
	for field := range t.viewCalculations {
		sources := map[string]bool{}
		share, err := t.canShareProgram(field.object, field.field, sources)
		if err != nil {
			return presentation.Scope{}, err
		}
		if share {
			maps.Copy(objects, sources)
		}
	}
	scope.Objects = sortedKeys(objects)
	err = t.QueryRow(t.ctx, changeHeadSQL).Scan(&scope.Cursor)
	return scope, err
}

// One response budget covers every column/source, including continuations
// and generated drilldowns. An early failure avoids retaining many wide pages.
func consumeViewBytes(remaining *int, v any) error {
	var size rowSize
	if err := json.NewEncoder(&size).Encode(v); err != nil {
		return err
	}
	*remaining -= int(size)
	if *remaining < 0 {
		return records.ErrQueryTooLarge
	}
	return nil
}

func (t *recordTx) viewPlan(object string, q records.Query) (selection, error) {
	if q.Source != nil || q.CandidateField != "" || q.CountOnly || !validQuery(q) {
		return selection{}, records.ErrInvalid
	}
	if err := t.allow(object, "read"); err != nil {
		return selection{}, err
	}
	if t.viewCalculations == nil {
		t.viewCalculations = make(map[calculationKey]bool)
	}
	return t.querySelection(object, &q)
}

func (t *recordTx) viewPage(object string, q records.Query) (records.QueryPage, error) {
	plan, err := t.viewPlan(object, q)
	if err != nil {
		return records.QueryPage{}, err
	}
	return t.pageFromSelection(object, q, plan)
}

// A label-only projection cannot authorize a target's rows or totals. Read just the
// current source mask and version, leaving even large memberships in SQL.
// Authorize a board once, then apply the same restriction to each lane.
func (t *recordTx) viewMembers(target string, source *presentation.Membership) (func(*selection), error) {
	if source == nil {
		return nil, nil
	}
	if err := t.allow(source.Object, "read"); err != nil {
		return nil, err
	}
	binding, ok := t.cat.RelationBinding(source.Object, source.Field)
	_, ft, _ := t.cat.RecordField(source.Object, source.Field)
	if !ok || (ft.Relation != "many" && ft.Relation != "parents") ||
		!slices.Contains(t.cat.RelationTargets(source.Object, source.Field), target) {
		return nil, records.ErrInvalid
	}
	card := t.baseSelection(source.Object)
	card.from += " AND o.id=" + addArg(&card.args, source.ID) + "::uuid"
	var mask metadata.RowScopes
	var version int64
	stmt := "SELECT " + card.mask + ",coalesce(l.version,1)" + card.tables + card.from
	if err := t.QueryRow(t.ctx, stmt, card.args...).Scan(&mask, &version); err != nil {
		return nil, err
	}
	if !t.relationIdentityVisible(source.Object, source.Field, mask) {
		return nil, records.ErrForbidden
	}
	if version != source.Version {
		return nil, records.ErrVersionConflict
	}
	scope, err := json.Marshal(source)
	if err != nil {
		return nil, err
	}
	return func(plan *selection) {
		t.restrictMembers(plan, binding, source.ID)
		plan.cursorScope = scope
	}, nil
}

func (r *RecordRepository) Kanban(ctx context.Context, p access.Principal, b presentation.Board) (presentation.BoardPage, error) {
	pages, err := b.Pages()
	if err != nil {
		return presentation.BoardPage{}, err
	}
	out := presentation.BoardPage{}
	err = r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(b.Object, "read"); err != nil {
			return err
		}
		if !presentation.BoardField(t.cat, b.Object, b.GroupBy) {
			return records.ErrInvalid
		}
		remaining := queryPageBytes
		if b.Manual {
			version, err := t.boardVersion(b.Object, b.GroupBy)
			if err != nil {
				return err
			}
			out.BoardVersion = version
		}
		members, err := t.viewMembers(b.Object, b.MembersOf)
		if err != nil {
			return err
		}
		for i, q := range pages {
			plan, err := t.viewPlan(b.Object, q)
			if err != nil {
				return err
			}
			if members != nil {
				members(&plan)
			}
			if b.Manual {
				orderBoard(&plan, b.GroupBy, b.Columns[i].Value, out.BoardVersion)
			}
			// Each column and continuation needs the same visibility and
			// inline editing hints as a live list, including member boards.
			t.enableLiveRules(b.Object, &plan)
			page, err := t.pageFromSelection(b.Object, q, plan)
			if err != nil {
				return err
			}
			if err = consumeViewBytes(&remaining, page); err != nil {
				return err
			}
			out.Columns = append(out.Columns, page)
		}
		out.Scope, err = t.presentationScope()
		return err
	})
	if err != nil {
		return presentation.BoardPage{}, err
	}
	return out, nil
}

// Compare the duration with the distance to the lower boundary. Adding
// arbitrary integer seconds to a timestamp could overflow PostgreSQL's
// range. Resolve every input with the regular filter and row-scope checks.
func (t *recordTx) calendarOverlap(plan *selection, s presentation.Source, from time.Time) error {
	compiler := filterCompiler{tx: t, object: s.Object, plan: plan, args: &plan.args}
	start, err := compiler.resolve(s.StartField)
	if err != nil {
		return err
	}
	duration, err := compiler.resolve(s.DurationField)
	if err != nil {
		return err
	}
	bound := addArg(&plan.args, from) + "::timestamptz"
	distance := "extract(epoch FROM (" + bound + " - " + start.sql + "))"
	guard := "(" + start.guard + ") AND (" + duration.guard + ")"
	if s.AllDayField != "" {
		flag, err := compiler.resolve(s.AllDayField)
		if err != nil {
			return err
		}
		guard += " AND (" + flag.guard + ")"
		// Subtract local wall times for whole days, including 23/25-hour days.
		zone := addArg(&plan.args, from.Location().String()) + "::text"
		distance = "CASE WHEN " + flag.sql + " AND mod(" + duration.sql + ",86400)=0 THEN " +
			"extract(epoch FROM (timezone(" + zone + "," + bound + ") - timezone(" + zone + "," + start.sql + "))) ELSE " + distance + " END"
	}
	overlap := "((" + duration.sql + " IS NULL AND " + start.sql + " >= " + bound + ") OR (" +
		duration.sql + " > 0 AND " + duration.sql + " > " + distance + "))"
	if s.EndField != "" {
		end, err := compiler.resolve(s.EndField)
		if err != nil {
			return err
		}
		guard += " AND (" + end.guard + ")"
		overlap = "((" + end.sql + " > " + bound + " AND " + end.sql + " > " + start.sql +
			") OR (" + end.sql + " IS NULL AND " + overlap + "))"
	}
	plan.from += " AND " + guard + " AND " + overlap
	return nil
}

func (r *RecordRepository) Calendar(ctx context.Context, p access.Principal, c presentation.Calendar) (presentation.CalendarPage, error) {
	loc, err := c.Location()
	if err != nil {
		return presentation.CalendarPage{}, err
	}
	var out presentation.CalendarPage
	err = r.run(ctx, p, func(t *recordTx) error {
		pages := make([]records.QueryPage, len(c.Sources))
		allDay := make([]bool, len(c.Sources))
		remaining := queryPageBytes
		for i, s := range c.Sources {
			if err := t.allow(s.Object, "read"); err != nil {
				return err
			}
			kind, err := s.Kind(t.cat)
			if err != nil {
				return err
			}
			allDay[i] = kind == "date"
			q, err := c.PageQuery(i, loc, allDay[i], t.cat)
			if err != nil {
				return err
			}
			plan, err := t.viewPlan(s.Object, q)
			if err != nil {
				return err
			}
			members, err := t.viewMembers(s.Object, s.MembersOf)
			if err != nil {
				return err
			}
			if members != nil {
				members(&plan)
			}
			if s.DurationField != "" {
				if err = t.calendarOverlap(&plan, s, c.Start(loc)); err != nil {
					return err
				}
			}
			pages[i], err = t.pageFromSelection(s.Object, q, plan)
			if err != nil {
				return err
			}
			if s.PreferRoot {
				if err = t.preferCalendarRoots(s, &pages[i]); err != nil {
					return err
				}
			}
			if err = consumeViewBytes(&remaining, pages[i]); err != nil {
				return err
			}
		}
		out = c.Merge(loc, pages, allDay)
		var err error
		out.Scope, err = t.presentationScope()
		return err
	})
	if err != nil {
		return presentation.CalendarPage{}, err
	}
	return out, nil
}

func (r *RecordRepository) Analytics(ctx context.Context, p access.Principal, d presentation.Dataset) (presentation.DatasetPage, error) {
	if err := d.Validate(); err != nil {
		return presentation.DatasetPage{}, err
	}
	var out presentation.DatasetPage
	err := r.run(ctx, p, func(t *recordTx) error {
		q := d.Query
		if q.Limit == 0 {
			q.Limit = records.DefaultPageSize
		}
		plan, err := t.viewPlan(d.Object, q)
		if err != nil {
			return err
		}
		if d.RecordID != "" {
			// Intersect the live selection with the saved card before any
			// grouping. A filtered or inaccessible card contributes no rows.
			plan.from += " AND o.id=" + addArg(&plan.args, d.RecordID) + "::uuid"
			plan.cursorScope = []byte(d.RecordID)
		}
		members, err := t.viewMembers(d.Object, d.MembersOf)
		if err != nil {
			return err
		}
		if members != nil {
			members(&plan)
		}
		switch d.Kind {
		case "records":
			var page records.QueryPage
			page, err = t.pageFromSelection(d.Object, q, plan)
			out.Records = &page
		case "activity":
			out.Activity, err = t.activityPage(d.Object, plan, d.Before, q.Limit)
		default:
			if d.PipelineMetric != nil {
				err = t.pipelineGroups(d, plan, &out)
			} else {
				out.Groups, err = t.aggregateGroups(d, plan)
			}
		}
		if err != nil {
			return err
		}
		out.Scope, err = t.presentationScope()
		return err
	})
	if err != nil {
		return presentation.DatasetPage{}, err
	}
	return out, nil
}

func (t *recordTx) activityPage(object string, plan selection, before int64, limit int) (*presentation.ActivityPage, error) {
	// Historical timestamps require the feed grant on each matching card.
	// The base plan already enforces present-day read access and criteria.
	if err := t.allow(object, "read_feed"); err != nil {
		return nil, err
	}
	plan.from += " AND " + t.sourceFilter(object, t.decisions[object], "read_feed", &plan.args, &plan)
	plan.tables += " JOIN " + recordChanges + " h ON h.record_id=o.id AND h.object_key=$1"
	plan.from += " AND h.action<>'purge'"
	if before != 0 {
		plan.from += " AND h.event_id<" + addArg(&plan.args, before)
	}
	stmt := "SELECT h.event_id,h.record_id::text,h.version,h.action,h.changed_at" + plan.tables + plan.from +
		" ORDER BY h.event_id DESC LIMIT " + addArg(&plan.args, limit+1)
	rows, err := t.Query(t.ctx, stmt, plan.args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	page := &presentation.ActivityPage{Items: []presentation.Activity{}}
	for rows.Next() {
		if len(page.Items) == limit {
			page.NextBefore = page.Items[limit-1].EventID
			break
		}
		var a presentation.Activity
		a.Object = object
		if err := rows.Scan(&a.EventID, &a.ID, &a.Version, &a.Action, &a.At); err != nil {
			return nil, err
		}
		page.Items = append(page.Items, a)
	}
	return page, rows.Err()
}

// Check ownership against the complete readable CRM list, independently of
// task offsets. Keep the original record cursor even for an empty result.
func (t *recordTx) preferCalendarRoots(s presentation.Source, page *records.QueryPage) error {
	schedule, ok := t.rootSchedule(s.Object)
	if !ok || schedule.Start != s.StartField || len(page.Items) == 0 {
		return nil
	}
	if err := t.allow("Task", "read"); err != nil {
		if err == records.ErrForbidden || err == records.ErrNotFound {
			return nil
		}
		return err
	}
	plan := t.baseSelection("Task")
	if err := t.scopeCRMTasks(&plan, s.Object); err != nil {
		return err
	}
	for _, a := range t.cat.Attributes("Task") {
		if a.Key == "start" || a.Key == "end" {
			guard, err := t.visibleAt("Task", a, plan.mask, &plan.args)
			if err == records.ErrInvalid {
				return nil
			}
			if err != nil {
				return err
			}
			plan.from += " AND " + guard
		}
	}
	ids := make([]string, 0, len(page.Items))
	for _, item := range page.Items {
		ids = append(ids, item.ID)
	}
	owners := addArg(&plan.args, ids)
	plan.from += " AND o.id IN (SELECT task_id FROM " + taskContexts + " WHERE crm_root AND context_id=ANY(" + owners + "::text[]::uuid[]))"
	stmt := "SELECT c.context_id::text, r.first_at,r.last_at FROM (SELECT o.id,o." + attr("start") + " first_at,o." + attr("end") + " last_at" + plan.tables + plan.from + ") r JOIN " + taskContexts + " c ON c.task_id=r.id AND c.crm_root"
	rows, err := t.Query(t.ctx, stmt, plan.args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	roots := map[string][2]*time.Time{}
	for rows.Next() {
		var id string
		var dates [2]*time.Time
		if err := rows.Scan(&id, &dates[0], &dates[1]); err != nil {
			return err
		}
		roots[id] = dates
	}
	if err := rows.Err(); err != nil {
		return err
	}
	keep := page.Items[:0]
	for _, row := range page.Items {
		dates, owned := roots[row.ID]
		if !owned {
			keep = append(keep, row)
			continue
		}
		for i, field := range []string{schedule.Start, schedule.End} {
			if field == "" || (i == 1 && field != s.EndField) {
				continue
			}
			value, err := t.rootValue(s.Object, field, i == 1, false, row.Values[field])
			if err == nil && i == 1 && value == nil && schedule.Duration != "" && s.DurationField == schedule.Duration {
				value, err = computedRootEnd(map[string]any{"start": row.Values[schedule.Start], "duration": row.Values[schedule.Duration]})
			}
			if err != nil {
				return err
			}
			if value == nil && dates[i] == nil {
				continue
			}
			raw, _ := value.(string)
			at, err := time.Parse(time.RFC3339Nano, raw)
			if err != nil || dates[i] == nil || !at.Equal(*dates[i]) {
				return records.ErrConflict
			}
		}
	}
	page.Items = keep
	return nil
}
