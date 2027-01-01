package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const (
	queryPageBytes = 4 << 20
	maxQueryChunk  = 100
)

func validSearch(s string) bool {
	return strings.TrimSpace(s) != "" && utf8.ValidString(s) && utf8.RuneCountInString(s) <= 256 && !strings.ContainsRune(s, 0)
}

func validQuery(q records.Query) bool {
	return (q.ID == "" || records.ValidID(q.ID)) && q.Limit >= 1 && q.Limit <= records.MaxRequestRecords && len(q.Fields) <= 1000 && len(q.Sort) <= 5 &&
		(!q.CountOnly || q.Cursor == "" && len(q.RelatedFields) == 0) && (q.Search == "" || validSearch(q.Search))
}

func (r *RecordRepository) Query(ctx context.Context, p iam.Principal, object string, q records.Query) (records.QueryPage, error) {
	if q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	if !validQuery(q) {
		return records.QueryPage{}, records.ErrInvalid
	}
	var page records.QueryPage
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		var err error
		page, err = t.queryPageForReader(object, q, r.transaction == nil && p.KeyID == "")
		if isCalculationOverflow(err) && (len(q.Filter) > 0 || q.FilterText != "") {
			path := "/filter"
			if q.FilterText != "" {
				path = "/filterText"
			}
			return &records.FieldError{Object: object, Path: path, Code: "calculation_overflow"}
		}
		return err
	})
	if err != nil {
		return records.QueryPage{}, err
	}
	return page, nil
}

func (t *recordTx) queryPage(object string, q records.Query) (records.QueryPage, error) {
	return t.queryPageForReader(object, q, false)
}

func (t *recordTx) queryPageForReader(object string, q records.Query, browser bool) (records.QueryPage, error) {
	plan, err := t.querySelection(object, &q)
	if err != nil {
		return records.QueryPage{}, err
	}
	plan.displayAssignments = browser && object == "Task"
	if q.LiveList {
		t.enableLiveRules(object, &plan)
	}
	return t.pageFromSelection(object, q, plan)
}

// The table, board, calendar, metrics and activity share projection checks,
// active rows, SQL permissions, the filter compiler and title search.
func (t *recordTx) querySelection(object string, q *records.Query) (selection, error) {
	placement, err := q.TaskPlacement(object, t.actor.KeyID == "")
	if err != nil {
		return selection{}, err
	}
	plan := t.baseSelection(object)
	plan.taskOutcome = object == "Task"
	plan.includeAvatar = q.IncludeAvatar
	plan.includeCover = q.IncludeCover
	plan.source = q.Source
	if q.ID != "" {
		plan.from += " AND o.id=" + addArg(&plan.args, q.ID)
	}
	if q.CandidateField != "" && q.Fields == nil {
		q.Fields = []string{}
		if title := t.readableTitle(object); title != "" {
			q.Fields = append(q.Fields, title)
		}
	}
	if q.Fields != nil {
		plan.fields = make(map[string]bool, len(q.Fields))
		for _, key := range q.Fields {
			if _, ok := t.defs.Objects[object].Fields[key]; !ok || plan.fields[key] || !records.ReadableField(t.cat, t.actor, object, key) || !t.decisions[object].Permits("read", metadata.PotentialScopes, key) {
				return plan, records.ErrInvalid
			}
			plan.fields[key] = true
		}
	}
	var predicate string
	if q.CandidateField != "" {
		predicate, err = t.candidateFilter(object, *q, &plan, placement)
	} else {
		predicate, err = t.queryFilter(object, q.Filter, q.FilterText, &plan)
	}
	if err != nil {
		return plan, err
	}
	plan.from += " AND (" + predicate + ")"
	if q.Search != "" {
		if _, err := t.matchTitle(object, q.Search, &plan); err != nil {
			return plan, err
		}
	}
	return plan, nil
}

func (t *recordTx) pageFromSelection(object string, q records.Query, plan selection) (records.QueryPage, error) {
	page := records.QueryPage{Items: []records.Row{}}
	countArgs := plan.args
	order, err := t.queryOrder(object, q, &plan)
	if err != nil {
		return page, err
	}
	// A live reselection can keep the anchor issued for its old columns.
	// All other inputs, including sort, predicates, actor and catalog, must
	// still match. Subsequent cursors use the new projection as usual.
	anchor := order
	if old := plan.cursorProjection; old != nil && q.Cursor != "" {
		previous := q
		previous.Fields, previous.RelatedFields = old.Fields, old.RelatedFields
		previous.IncludeAvatar, previous.IncludeCover = old.IncludeAvatar, old.IncludeCover
		anchor.fingerprint, err = t.queryFingerprint(object, previous)
		if err != nil {
			return page, err
		}
	}
	pos, err := anchor.decode(q.Cursor)
	if err != nil {
		return page, err
	}
	if plan.manualBoard && pos.ID != "" {
		pos.Values, err = t.boardAnchor(plan, pos.ID)
		if err != nil {
			return page, err
		}
	}
	// Count the whole selection before seeking, even on an empty final page.
	if q.IncludeTotal || q.CountOnly {
		var total int64
		if err := t.QueryRow(t.ctx, "SELECT count(*)"+plan.tables+plan.from, countArgs...).Scan(&total); err != nil {
			return page, err
		}
		page.Total = &total
	}
	if q.CountOnly {
		return page, nil
	}
	return t.readQueryPage(object, q, plan, order, pos, page)
}

// Encoder writes the same escaped JSON as Marshal plus one newline.
// Count bytes without allocating a second copy of every encoded row.
type rowSize int

func (n *rowSize) Write(p []byte) (int, error) { *n += rowSize(len(p)); return len(p), nil }

// A byte can expand to a six-byte JSON escape, including in object keys.
// Cap the multiplication once the string alone would exhaust the page.
func escapedBound(s string) int { return 6 * min(len(s), queryPageBytes) }

// Projected multi-links can nest an image descriptor inside an array of
// tuples. Deeper documents and unfamiliar types use the real encoder.
func queryValueBound(value any, depth int) int {
	if depth > 4 {
		return queryPageBytes + 1
	}
	switch v := value.(type) {
	case nil, bool:
		return 5
	case int, int64:
		return 20
	case string:
		return 2 + escapedBound(v)
	case map[string]any:
		n := 4 // braces or null
		for key, item := range v {
			n += 4 + escapedBound(key) + queryValueBound(item, depth+1)
			if n > queryPageBytes {
				break
			}
		}
		return n
	case []any:
		n := 4 // brackets or null
		for _, item := range v {
			n += 1 + queryValueBound(item, depth+1)
			if n > queryPageBytes {
				break
			}
		}
		return n
	default:
		return queryPageBytes + 1
	}
}

func imageBound(v *fieldtypes.ImageVariant) int {
	if v == nil {
		return 0
	}
	// Include the longer "avatar" key and 20 bytes per dimension.
	return len(`,"avatar":{"id":"","width":0,"height":0}`) + 40 + escapedBound(v.ID)
}

func queryPageBound(rows []records.Row, remaining int) (int, bool) {
	for _, row := range rows {
		if row.WorkflowTask != nil || row.BookingRestricted || len(row.Warnings) > 0 || len(row.RuleStates) > 0 {
			return 0, false
		}
		remaining -= 64 + escapedBound(row.ID) + queryValueBound(row.Values, 0) // fixed keys, quotes, braces and version
		remaining -= imageBound(row.Avatar) + imageBound(row.Cover)
		if len(row.RelatedValues) > 0 {
			remaining -= len(`,"relatedValues":`) + queryValueBound(row.RelatedValues, 0)
		}
		if len(row.RelationAccess) > 0 {
			remaining -= len(`,"relationAccess":{}`)
			for key, link := range row.RelationAccess {
				remaining -= len(`"":{"canOpen":false},`) + escapedBound(key) + imageBound(link.Avatar) + imageBound(link.Cover)
				if remaining < 0 {
					return 0, false
				}
			}
		}
		if remaining < 0 {
			return 0, false
		}
	}
	return remaining, true
}

type queryPageBudget struct {
	remaining int
	exact     bool
}

// Return the accepted row count and a hint for the next SQL fetch. An
// estimate can save encoding work, but must never shorten a page or force
// smaller fetches. Switch to exact accounting at most once per page.
func (b *queryPageBudget) take(previous, rows []records.Row, final bool) (int, int, error) {
	if len(rows) == 0 {
		return 0, 0, nil
	}
	if !b.exact {
		left, ok := queryPageBound(rows, b.remaining)
		meanBound := (b.remaining - left) / len(rows)
		if ok && (final || left >= maxQueryChunk*meanBound) {
			b.remaining = left
			return len(rows), maxQueryChunk, nil
		}
	}
	var size rowSize
	encoder := json.NewEncoder(&size)
	if !b.exact {
		for i := range previous {
			if err := encoder.Encode(&previous[i]); err != nil {
				return 0, 0, err
			}
		}
		b.remaining = queryPageBytes - int(size) + len(previous) // exclude one newline per row
		b.exact = true
	}
	before := b.remaining
	for i := range rows {
		size = 0
		if err := encoder.Encode(&rows[i]); err != nil {
			return 0, 0, err
		}
		n := int(size) - 1
		if n > b.remaining {
			return i, 0, nil
		}
		b.remaining -= n
	}
	mean := (before - b.remaining) / len(rows)
	return len(rows), min(maxQueryChunk, b.remaining/mean+1), nil
}

// Start with a small sample for free-form documents. The component is only
// a cost hint, never a validation or size limit. Ordinary list projections
// keep the single-round-trip path for up to 100 rows.
func (t *recordTx) initialQueryChunk(object string, plan selection, related *relatedPlan) int {
	large := func(f metadata.Field) bool {
		switch t.defs.FieldTypes[f.Type].Component {
		case "long_text", "rich_text", "string_array", "attachments":
			return true
		}
		return false
	}
	if related != nil {
		for _, p := range related.paths {
			if large(t.defs.Objects[p.object].Fields[p.field]) {
				return 8
			}
		}
	}
	for field, f := range t.defs.Objects[object].Fields {
		if plan.fields != nil && !plan.fields[field] {
			continue
		}
		if large(f) && records.ReadableField(t.cat, t.actor, object, field) && t.decisions[object].Permits("read", metadata.PotentialScopes, field) {
			return 8
		}
	}
	return maxQueryChunk
}

func (t *recordTx) readQueryPage(object string, q records.Query, base selection, order queryOrder, pos queryPosition, page records.QueryPage) (records.QueryPage, error) {
	related, err := t.displayPlan(object, q.RelatedFields)
	if err != nil {
		return page, err
	}
	related.includeLinks(base.fields)
	budget := queryPageBudget{remaining: queryPageBytes}
	chunk := t.initialQueryChunk(object, base, related)
	skip := q.LiveOffset
	if w := base.liveWindow; w != nil && w.Start.ID != "" {
		pos = queryPosition{ID: w.Start.ID, Values: w.Start.Values}
		skip -= w.Start.Offset
	}
	for {
		plan := base
		plan.args = slices.Clone(base.args)
		requested := q.Limit - len(page.Items)
		// Only the final chunk needs an extra row for the cursor. Consume
		// every accepted row of an intermediate chunk, including its last.
		fetch := min(chunk, requested+1)
		if fetch == requested {
			fetch++
		}
		order.apply(&plan, pos, fetch)
		// Once the first batch is consumed, the normal seek position
		// already includes the offset. Never skip it again within a page.
		if len(page.Items) == 0 && skip > 0 {
			plan.from += " OFFSET " + addArg(&plan.args, skip)
		}
		rows, err := t.loadSelection(object, &plan, false)
		if err != nil {
			return page, err
		}
		final := len(rows) < fetch || len(rows) > requested
		if !final && related != nil && related.memo == nil {
			related.memo = make(displayMemo)
		}
		candidates := rows[:min(len(rows), requested)]
		if err := related.project(t, object, candidates); err != nil {
			return page, err
		}
		if err := t.exposeTagNames(object, candidates...); err != nil {
			return page, err
		}
		// The assignee's description can be much larger than its stored
		// copy. Charge it before advancing either a cursor or an offset.
		if plan.displayAssignments {
			if err := t.displayAssignments(candidates); err != nil {
				return page, err
			}
		}
		n, next, err := budget.take(page.Items, candidates, final)
		if err != nil {
			return page, err
		}
		if n > 0 {
			if w := base.liveWindow; w != nil {
				// Capture only accepted rows. Never advance past a row
				// withheld by the byte budget or by the extra cursor probe.
				save := func(i int) records.LiveAnchor {
					a := records.LiveAnchor{Offset: q.LiveOffset + len(page.Items) + i + 1, ID: rows[i].ID}
					if len(plan.positions) > 0 {
						a.Values = plan.positions[i]
						// Hidden sort keys can be much larger than the visible
						// projection. Oversized anchors fall back to OFFSET.
						size := 0
						for _, value := range a.Values {
							if value != nil {
								size += len(*value)
							}
						}
						if size > maxCursorBytes {
							return records.LiveAnchor{}
						}
					}
					return a
				}
				if mid := q.Limit/2 - len(page.Items) - 1; mid >= 0 && mid < n {
					w.Middle = save(mid)
				}
				w.End = save(n - 1)
			}
			page.Items = append(page.Items, rows[:n]...)
			pos = queryPosition{ID: rows[n-1].ID}
			if len(plan.positions) > 0 {
				pos.Values = plan.positions[n-1]
			}
		}
		if n < len(rows) {
			if len(page.Items) == 0 {
				return page, records.ErrQueryTooLarge
			}
			page.NextCursor, err = order.encode(pos)
			return page, err
		}
		if final {
			return page, nil
		}
		chunk = next
	}
}

func (t *recordTx) matchTitle(object, search string, plan *selection) (string, error) {
	title, predicate, err := t.titleMatch(object, search, plan)
	if err == nil {
		plan.from += " AND " + predicate
	}
	return title, err
}

func (t *recordTx) titleMatch(object, search string, plan *selection) (string, string, error) {
	var field string
	obj := t.defs.Objects[object]
	if json.Unmarshal(obj.Settings["titleField"], &field) != nil || !expressions.QueryEnabled(obj.Fields[field], "search") {
		return "", "", records.ErrInvalid
	}
	for _, a := range t.cat.Attributes(object) {
		if a.Field != field || a.Kind != "text" || a.Storage != "column" {
			continue
		}
		guard, err := t.visibleAt(object, a, plan.mask, &plan.args)
		if err != nil {
			return "", "", err
		}
		match := "strpos(" + lowerQueryText("o."+attr(a.Key)) + ", " + lowerQueryText(addArg(&plan.args, search)) + ") > 0"
		return field, guarded(guard, match), nil
	}
	return "", "", records.ErrInvalid
}

func (t *recordTx) readableTitle(object string) string {
	var title string
	if json.Unmarshal(t.defs.Objects[object].Settings["titleField"], &title) == nil &&
		records.ReadableField(t.cat, t.actor, object, title) && t.decisions[object].Permits("read", metadata.PotentialScopes, title) {
		return title
	}
	return ""
}

// Use the same exact collection membership and row-specific field grants as
// a filter on one object. A title can be projected even if text search is off.
func (t *recordTx) matchTag(object, tag string, plan *selection) (string, error) {
	field := t.cat.TagField(object)
	if field == "" {
		return "", records.ErrInvalid
	}
	filter, err := json.Marshal(map[string]string{"field": field, "op": "contains", "value": tag})
	if err != nil {
		return "", err
	}
	predicate, err := t.queryFilter(object, filter, "", plan)
	if err != nil {
		return "", err
	}
	plan.from += " AND (" + predicate + ")"
	return t.readableTitle(object), nil
}

func (r *RecordRepository) Search(ctx context.Context, p iam.Principal, q records.Search) (records.SearchPage, error) {
	return r.search(ctx, p, q, nil)
}

func (r *RecordRepository) SearchSnapshot(ctx context.Context, p iam.Principal, q records.Search, emit func(records.SearchItem) error) error {
	if emit == nil {
		return records.ErrInvalid
	}
	_, err := r.search(ctx, p, q, emit)
	return err
}

func (r *RecordRepository) search(ctx context.Context, p iam.Principal, q records.Search, emit func(records.SearchItem) error) (records.SearchPage, error) {
	if (q.Group == "snapshot") != (emit != nil) {
		return records.SearchPage{}, records.ErrInvalid
	}
	if emit == nil && q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	if q.Limit < 0 || q.Limit > records.MaxRequestRecords ||
		!q.ValidPage(p.KeyID == "") ||
		q.Tag == "" && !validSearch(q.Search) ||
		q.Tag != "" && (q.Search != "" || !records.ValidSearchTag(q.Tag, p.KeyID != "")) {
		return records.SearchPage{}, records.ErrInvalid
	}
	page := records.SearchPage{Items: []records.SearchItem{}}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := authorizePrincipal(ctx, t.Tx, p, iam.RecordReadScope); err != nil {
			return err
		}
		limit := q.Limit
		var order queryOrder
		var after queryPosition
		if q.Group != "" {
			page.Totals = &records.SearchTotals{}
		} else if q.Tag != "" {
			// Look ahead across object boundaries to avoid a spurious final page.
			limit++
			shape := q
			shape.Cursor, shape.Limit = "", 0
			fingerprint, err := t.cursorFingerprint("", shape)
			if err != nil {
				return err
			}
			order.fingerprint = fingerprint
			after, err = order.decode(q.Cursor)
			if err != nil || q.Cursor != "" && !metadata.ValidObjectKey(after.Object) {
				return records.ErrInvalid
			}
		}
		remaining := queryPageBytes
		offset := int64(q.Offset)
		var filesReadable *bool // One file permission check across all searched objects.
		for _, pass := range t.searchPasses(q) {
			object := pass.object
			use := t.cat.ObjectUse(object)
			if object < after.Object || !use.Visible || q.Object != "" && q.Object != object && object != "Task" {
				continue
			}
			// Tags span dedicated workspaces on both transports. Browser text
			// search also includes tasks, while v1 excludes all service objects.
			if use.ServiceOnly && q.Tag == "" && (object != "Task" || p.KeyID != "") {
				continue
			}
			d, err := t.decision(object)
			if errors.Is(err, records.ErrNotFound) {
				continue
			}
			if err != nil {
				return err
			}
			if !d.AllowsObject(object, "read") {
				continue
			}
			plan := t.baseSelection(object)
			plan.includeAvatar = q.IncludeAvatar
			plan.includeCover = q.IncludeCover
			var title string
			if q.Tag != "" {
				title, err = t.matchTag(object, q.Tag, &plan)
			} else if len(pass.fields) > 0 {
				title, err = t.matchContent(object, q, pass.fields, &plan)
			} else {
				title, err = t.matchTitle(object, t.globalTitleTerm(object, q), &plan)
			}
			if errors.Is(err, records.ErrInvalid) {
				continue
			}
			if err != nil {
				return err
			}
			plan.fields = map[string]bool{}
			if title != "" {
				plan.fields[title] = true
			}
			if emit != nil {
				plan.fields["updatedAt"] = true
				if err := t.visitSearchMatches(object, plan, emit); err != nil {
					return err
				}
				continue
			}
			if page.Totals != nil {
				// Count using the exact predicate used for projection, before the
				// page boundary, including scopes on the matching attribute.
				var count int64
				if err := t.QueryRow(ctx, "SELECT count(*)"+plan.tables+plan.from, plan.args...).Scan(&count); err != nil {
					return err
				}
				group := "records"
				if object == "Task" {
					group = "tasks"
					page.Totals.Tasks += count
				} else {
					page.Totals.Records += count
				}
				if q.Group != "all" && q.Group != group || len(page.Items) == limit || remaining == 0 {
					continue
				}
				if count <= offset {
					offset -= count
					continue
				}
				if q.Group != "all" {
					plan.fields["updatedAt"] = true
				}
			}
			if object == after.Object {
				plan.from += " AND o.id > " + addArg(&plan.args, after.ID)
			}
			plan.from += " ORDER BY o.id LIMIT " + addArg(&plan.args, limit-len(page.Items))
			if offset > 0 {
				plan.from += " OFFSET " + addArg(&plan.args, offset)
				offset = 0
			}
			plan.filesReadable = filesReadable
			rows, err := t.loadSelection(object, &plan, false)
			filesReadable = plan.filesReadable
			if err != nil {
				return err
			}
			for i, row := range rows {
				item := records.SearchItem{Object: object, Row: row}
				if len(pass.fields) > 0 {
					item.Snippet = &plan.snippets[i]
				}
				data, err := json.Marshal(item)
				if err != nil {
					return err
				}
				if q.Tag != "" && page.Totals == nil && len(page.Items) > 0 && (len(page.Items) == q.Limit || len(data) > remaining) {
					last := page.Items[len(page.Items)-1]
					page.NextCursor, err = order.encode(queryPosition{Object: last.Object, ID: last.Row.ID})
					return err
				}
				if page.Totals != nil && len(page.Items) > 0 && len(data) > remaining {
					// Keep counting later objects even when this page is full.
					remaining = 0
					break
				}
				remaining -= len(data)
				if remaining < 0 {
					return records.ErrQueryTooLarge
				}
				page.Items = append(page.Items, item)
			}
			if page.Totals == nil && len(page.Items) == limit {
				break
			}
		}
		return nil
	})
	if err != nil {
		return records.SearchPage{}, err
	}
	return page, nil
}

// Seek by the same stable ID used by ordinary search. Each chunk gets fresh
// projection buffers, while the predicates and the transaction stay fixed.
func (t *recordTx) visitSearchMatches(object string, base selection, emit func(records.SearchItem) error) error {
	var after string
	for {
		plan := base
		if after != "" {
			plan.from += " AND o.id > " + addArg(&plan.args, after)
		}
		plan.from += " ORDER BY o.id LIMIT " + addArg(&plan.args, maxQueryChunk)
		rows, err := t.loadSelection(object, &plan, false)
		if err != nil {
			return err
		}
		for i, row := range rows {
			item := records.SearchItem{Object: object, Row: row}
			if plan.searchSnippet != "" {
				item.Snippet = &plan.snippets[i]
			}
			if err := emit(item); err != nil {
				return err
			}
		}
		if len(rows) < maxQueryChunk {
			return nil
		}
		after = rows[len(rows)-1].ID
	}
}
