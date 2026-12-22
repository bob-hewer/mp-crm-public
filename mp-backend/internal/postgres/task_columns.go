package postgres

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

type taskColumn struct {
	tasks.Column
	measure expressions.ScalarReduction
	digest  hash.Hash
	ids     []string
	loaded  int
}

// Only inspect the grouping fields and optional measure before paging. Hydrate the
// requested cards once, with the ordinary related-field and byte limits.
func (t *recordTx) taskBoardPage(q tasks.Query, query records.Query, plan selection, page *tasks.Page) error {
	acl, err := recordACLRevision(t.ctx, t.Tx)
	if err != nil {
		return err
	}
	page.ACL = acl
	var field string
	var measure expressions.ScalarReduction
	if m := q.Measure; m != nil {
		path, err := expressions.ResolvePath(t.cat, "Task", m.Field)
		if err != nil || len(path.Steps) > 0 || path.Attribute.Role != "value" {
			return records.ErrInvalid
		}
		field = path.Attribute.Field
		if m.Op != "count" && t.defs.Objects["Task"].Fields[field].Type == "currency" && t.cat.FixedCurrency(path) == "" {
			return records.ErrInvalid
		}
		// Require a queryable attribute. The ordinary row projection below
		// applies its read mask separately to each card in the selection.
		permitted, err := t.queryPermits("Task", path.Attribute)
		if err != nil || len(readableMasks("Task", permitted)) == 0 {
			return records.ErrInvalid
		}
		measure, err = expressions.NewScalarReduction(strings.ToUpper(m.Op), path.Kind)
		if err != nil {
			return err
		}
	}
	columns := map[string]*taskColumn{}
	column := func(id string) *taskColumn {
		if columns[id] == nil {
			columns[id] = &taskColumn{Column: tasks.Column{ID: id}, measure: measure, digest: sha256.New()}
		}
		return columns[id]
	}
	if q.Column != "" {
		column(q.Column)
	}
	visit := func(row records.Row, id string) error {
		if id == "" || q.Column != "" && id != q.Column {
			return nil
		}
		c := column(id)
		if q.GroupBy == "stage" && row.Values["stageId"] == id {
			c.Occupied = true
		}
		if q.GroupBy == "assignee" && records.ValidID(id) {
			c.Label, _ = row.Values["assigneeName"].(string)
		}
		// An intervening edit may move a card over the offset without
		// affecting the count. Fingerprint only visible IDs and versions.
		fmt.Fprintln(c.digest, row.ID, row.Version)
		if c.Total >= q.Offset && len(c.ids) < q.Limit {
			c.ids = append(c.ids, row.ID)
		}
		c.Total++
		if q.Measure != nil {
			if visible := row.RuleStates[field].Visible; visible == nil || *visible {
				return c.measure.Add(row.Values[q.Measure.Field])
			}
		}
		return nil
	}
	if err := t.visitTaskGroups(q, query, plan, field, visit); err != nil {
		return err
	}
	keys := sortedKeys(columns)
	ids := map[string]*taskColumn{}
	// Share the request budget between nonempty columns. A column with no
	// room starts at offset zero when it first enters the viewport.
	for i := 0; i < q.Limit && len(ids) < records.MaxRequestRecords; i++ {
		before := len(ids)
		for _, key := range keys {
			c := columns[key]
			if i < len(c.ids) {
				ids[c.ids[i]] = c
				if len(ids) == records.MaxRequestRecords {
					break
				}
			}
		}
		if len(ids) == before {
			break
		}
	}
	plan.from += " AND o.id=ANY(" + addArg(&plan.args, sortedKeys(ids)) + "::text[]::uuid[])"
	query.Limit, query.LiveOffset, query.IncludeTotal = records.MaxRequestRecords, 0, false
	result, err := t.pageFromSelection("Task", query, plan)
	if err != nil {
		return err
	}
	page.Items = result.Items
	for _, row := range result.Items {
		ids[row.ID].loaded++
	}
	var total int64
	for _, key := range keys {
		c := columns[key]
		total += int64(c.Total)
		if next := q.Offset + c.loaded; next < c.Total {
			c.NextOffset = &next
		}
		if q.Measure != nil {
			c.Aggregate, err = c.measure.Result()
			if err != nil {
				return err
			}
		}
		c.Revision = hex.EncodeToString(c.digest.Sum(nil))
		page.Columns = append(page.Columns, c.Column)
	}
	if q.IncludeTotal {
		page.Total = &total
	}
	return nil
}

func (t *recordTx) visitTaskGroups(q tasks.Query, query records.Query, plan selection, measureField string, visit func(records.Row, string) error) error {
	fields := map[string]bool{}
	include := func(field string) {
		if plan.fields == nil || plan.fields[field] {
			fields[field] = true
		}
	}
	include(q.GroupBy)
	var fallback map[string]string
	var err error
	switch q.GroupBy {
	case "board":
		if q.BoardID != "none" {
			return records.ErrInvalid
		}
	case "stage":
		include("status")
		if !fields["stage"] || !records.ValidID(q.BoardID) {
			return records.ErrInvalid
		}
		fallback, err = t.taskStageFallback(q.BoardID)
		if err != nil {
			return err
		}
	case "assignee":
		// The fixed assignee tab remains available when the relation
		// is omitted. Every such card belongs to "unavailable".
	case "start":
		include("deadline")
		if len(fields) == 0 {
			return records.ErrInvalid
		}
	case "deadline":
		if !fields["deadline"] || !q.DeadlineWeek {
			return records.ErrInvalid
		}
	default:
		if !fields[q.GroupBy] || t.defs.Objects["Task"].Fields[q.GroupBy].Type != "enum" {
			return records.ErrInvalid
		}
	}
	zone, err := q.Location()
	if err != nil {
		return err
	}
	// A measure may load a candidate grouping input (e.g. start or status)
	// that the caller omitted from the grouping projection.
	groupFields := fields
	if measureField != "" && !fields[measureField] {
		fields = maps.Clone(fields)
		fields[measureField] = true
	}
	t.narrowTaskColumn(q, &plan, fallback)
	plan.fields = fields
	plan.liveRules, plan.taskOutcome, plan.includeAvatar, plan.includeCover = nil, false, new(false), false
	t.enableLiveRules("Task", &plan)
	order, err := t.queryOrder("Task", query, &plan)
	if err != nil {
		return err
	}
	var pos queryPosition
	for {
		batch := plan
		batch.args = slices.Clone(plan.args)
		order.apply(&batch, pos, records.MaxRequestRecords)
		rows, err := t.loadSelection("Task", &batch, false)
		if err != nil {
			return err
		}
		for _, row := range rows {
			if err := visit(row, taskColumnID(q.GroupBy, row, groupFields, zone, fallback)); err != nil {
				return err
			}
		}
		if len(rows) < records.MaxRequestRecords {
			return nil
		}
		pos = queryPosition{ID: rows[len(rows)-1].ID}
		if len(batch.positions) > 0 {
			pos.Values = batch.positions[len(rows)-1]
		}
	}
}

// Restrict candidates only when the requested column implies a stored
// value. Membership still depends on projected values and live field rules
// in taskColumnID. Hidden values can belong to the fallback groups.
func (t *recordTx) narrowTaskColumn(q tasks.Query, plan *selection, fallback map[string]string) {
	if q.Column == "" || strings.ContainsRune(q.Column, 0) {
		return
	}
	if _, computed := t.cat.Computation("Task", q.GroupBy); computed {
		return
	}
	key, value := q.GroupBy, q.Column
	switch key {
	case "board", "start":
		return
	case "deadline":
		if value == "undated" {
			plan.from += " AND o." + attr(key) + " IS NULL"
		}
		return
	case "stage", "assignee":
		if !records.ValidID(value) {
			return
		}
		for _, id := range fallback {
			if value == id {
				return
			}
		}
		key += "Id"
	case "status":
		if value == "unplaced" {
			return
		}
	default:
		// visitTaskGroups accepts only single-select enum fields here.
		var ok bool
		if value, ok = strings.CutPrefix(value, "option:"); !ok {
			return
		}
	}
	plan.from += " AND o." + attr(key) + "=" + addArg(&plan.args, value)
}

func taskColumnID(group string, row records.Row, fields map[string]bool, zone *time.Location, fallback map[string]string) string {
	visible := func(key string) bool {
		show := row.RuleStates[key].Visible
		return fields[key] && (show == nil || *show)
	}
	switch group {
	case "board":
		return "none"
	case "stage":
		if visible(group) {
			if stage, ok := row.Values["stageId"].(string); ok {
				return stage
			}
			if visible("status") {
				status, _ := row.Values["status"].(string)
				if status == "in_progress" {
					status = "open"
				}
				if id := fallback[status]; id != "" {
					return id
				}
			}
		}
		return "unplaced"
	case "start":
		for _, field := range []string{"start", "deadline"} {
			raw, _ := row.Values[field].(string)
			if instant, err := time.Parse(time.RFC3339Nano, raw); visible(field) && err == nil {
				return strconv.Itoa((int(instant.In(zone).Weekday())+6)%7 + 1)
			}
		}
		return "undated"
	case "assignee":
		if link, present := row.RelationAccess[group]; !visible(group) || present && !link.CanOpen {
			return "unavailable"
		}
		id, present := row.Values["assigneeId"]
		if present && id == nil && row.Values["assigneeName"] == nil {
			return "unassigned"
		}
		name, _ := row.Values["assigneeName"].(string)
		if key, ok := id.(string); ok && strings.TrimSpace(name) != "" {
			return key
		}
		return "unavailable"
	case "deadline":
		value, present := row.Values[group]
		if !present || !visible(group) {
			return ""
		}
		if value == nil {
			return "undated"
		}
		raw, _ := value.(string)
		if instant, err := time.Parse(time.RFC3339Nano, raw); err == nil {
			return instant.In(zone).Format(time.DateOnly)
		}
		return ""
	}
	id, _ := row.Values[group].(string)
	if group != "status" {
		if id == "" || !visible(group) {
			return "missing"
		}
		return "option:" + id
	}
	if id == "" || !visible(group) {
		return "unplaced"
	}
	return id
}

// Tasks whose explicit stage was cleared by a status change use the first
// readable stage with that outcome, in the same order as the board picker.
func (t *recordTx) taskStageFallback(board string) (map[string]string, error) {
	if err := t.allow("TaskStage", "read"); err != nil {
		return nil, err
	}
	filter, err := json.Marshal(map[string]string{"field": "board", "op": "has", "value": board})
	if err != nil {
		return nil, err
	}
	query := records.Query{Fields: []string{"outcome"}, Filter: filter, Sort: []records.QuerySort{{Field: "position"}}, Limit: records.MaxRequestRecords, IncludeAvatar: new(false)}
	first := map[string]string{}
	for {
		page, err := t.queryPage("TaskStage", query)
		if err != nil {
			return nil, err
		}
		for _, row := range page.Items {
			if visible := row.RuleStates["outcome"].Visible; visible != nil && !*visible {
				continue
			}
			status, _ := row.Values["outcome"].(string)
			if status == "" {
				status = "open"
			}
			if first[status] == "" {
				first[status] = row.ID
			}
		}
		if page.NextCursor == "" {
			return first, nil
		}
		query.Cursor = page.NextCursor
	}
}
