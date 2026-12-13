package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const queryPageBytes = 4 << 20

func validSearch(s string) bool {
	return strings.TrimSpace(s) != "" && utf8.ValidString(s) && utf8.RuneCountInString(s) <= 256 && !strings.ContainsRune(s, 0)
}

func validQuery(q records.Query) bool {
	return q.Limit >= 1 && q.Limit <= records.MaxRequestRecords && len(q.Fields) <= 1000 && len(q.Sort) <= 5 &&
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
		page, err = t.queryPage(object, q)
		return err
	})
	if err != nil {
		return records.QueryPage{}, err
	}
	return page, nil
}

func (t *recordTx) queryPage(object string, q records.Query) (records.QueryPage, error) {
	plan, err := t.querySelection(object, &q)
	if err != nil {
		return records.QueryPage{}, err
	}
	return t.pageFromSelection(object, q, plan)
}

// The table, board, calendar, metrics and activity share projection checks,
// active rows, SQL permissions, the filter compiler and title search.
func (t *recordTx) querySelection(object string, q *records.Query) (selection, error) {
	plan := t.baseSelection(object)
	plan.includeAvatar = q.IncludeAvatar
	plan.includeCover = q.IncludeCover
	plan.source = q.Source
	if q.CandidateField != "" && q.Fields == nil {
		var title string
		q.Fields = []string{}
		if json.Unmarshal(t.defs.Objects[object].Settings["titleField"], &title) == nil && records.ReadableField(t.cat, t.actor, object, title) && t.decisions[object].Permits("read", metadata.AnyScope, title) {
			q.Fields = append(q.Fields, title)
		}
	}
	if q.Fields != nil {
		plan.fields = make(map[string]bool, len(q.Fields))
		for _, key := range q.Fields {
			if _, ok := t.defs.Objects[object].Fields[key]; !ok || plan.fields[key] || !records.ReadableField(t.cat, t.actor, object, key) || !t.decisions[object].Permits("read", metadata.AnyScope, key) {
				return plan, records.ErrInvalid
			}
			plan.fields[key] = true
		}
	}
	var predicate string
	var err error
	if q.CandidateField != "" {
		predicate, err = t.candidateFilter(object, *q, &plan)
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
	pos, err := order.decode(q.Cursor)
	if err != nil {
		return page, err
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

// Avoid a second JSON pass for typical scalar tables. Assume every byte
// in a string could produce a six-byte escape, and every integer has 20
// digits including its sign. Any uncertainty falls back to the real encoder.
func fitsScalarPage(rows []records.Row, remaining int) bool {
	for _, row := range rows {
		if len(row.RelatedValues) > 0 || len(row.Warnings) > 0 || len(row.RuleStates) > 0 || len(row.RelationAccess) > 0 || row.Avatar != nil || row.Cover != nil {
			return false
		}
		remaining -= 64 + 6*len(row.ID) // braces, fixed keys, quotes and version
		for k, v := range row.Values {
			remaining -= 4 + 6*len(k) // key quotes, colon and separator
			switch v := v.(type) {
			case nil, bool, int64:
				remaining -= 20
			case string:
				remaining -= 2 + 6*len(v)
			default:
				return false
			}
		}
		if remaining < 0 {
			return false
		}
	}
	return true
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
		if large(f) && records.ReadableField(t.cat, t.actor, object, field) && t.decisions[object].Permits("read", metadata.AnyScope, field) {
			return 8
		}
	}
	return 100
}

func (t *recordTx) readQueryPage(object string, q records.Query, base selection, order queryOrder, pos queryPosition, page records.QueryPage) (records.QueryPage, error) {
	related, err := t.displayPlan(object, q.RelatedFields)
	if err != nil {
		return page, err
	}
	related.includeLinks(base.fields)
	remaining := queryPageBytes
	chunk := t.initialQueryChunk(object, base, related)
	var size rowSize
	encoder := json.NewEncoder(&size)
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
		rows, err := t.loadSelection(object, &plan, false)
		if err != nil {
			return page, err
		}
		if err := related.project(t, object, rows[:min(len(rows), requested)]); err != nil {
			return page, err
		}
		final := len(rows) < fetch || len(rows) > requested
		fits := final && fitsScalarPage(rows[:min(len(rows), requested)], remaining)
		before := remaining
		for i, row := range rows {
			if i == requested {
				page.NextCursor, err = order.encode(pos)
				return page, err
			}
			if !fits {
				size = 0
				if err := encoder.Encode(row); err != nil {
					return page, err
				}
				bytes := int(size) - 1 // Exclude the encoder newline from the page budget.
				if bytes > remaining {
					if len(page.Items) == 0 {
						return page, records.ErrQueryTooLarge
					}
					page.NextCursor, err = order.encode(pos)
					return page, err
				}
				remaining -= bytes
			}
			page.Items = append(page.Items, row)
			pos = queryPosition{ID: row.ID}
			if len(plan.positions) > 0 {
				pos.Values = plan.positions[i]
			}
		}
		if final {
			return page, nil
		}
		// Use the last sample to bound speculative hydration. A single
		// oversized successor ends the page at the last accepted position.
		mean := (before - remaining) / len(rows)
		chunk = min(100, remaining/mean+1)
	}
}

func (t *recordTx) matchTitle(object, search string, plan *selection) (string, error) {
	var field string
	obj := t.defs.Objects[object]
	if json.Unmarshal(obj.Settings["titleField"], &field) != nil || !expressions.QueryEnabled(obj.Fields[field], "search") {
		return "", records.ErrInvalid
	}
	for _, a := range t.cat.Attributes(object) {
		if a.Field != field || a.Kind != "text" || a.Storage != "column" {
			continue
		}
		guard, err := t.queryVisibility(object, a, &plan.args)
		if err != nil {
			return "", err
		}
		plan.from += " AND (" + guard + ") AND strpos(" + lowerQueryText("o."+attr(a.Key)) + ", " + lowerQueryText(addArg(&plan.args, search)) + ") > 0"
		return field, nil
	}
	return "", records.ErrInvalid
}

func (r *RecordRepository) Search(ctx context.Context, p iam.Principal, q records.Search) (records.SearchPage, error) {
	if q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	if q.Limit < 1 || q.Limit > records.MaxRequestRecords || !validSearch(q.Search) {
		return records.SearchPage{}, records.ErrInvalid
	}
	page := records.SearchPage{Items: []records.SearchItem{}}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := authorizePrincipal(ctx, t.Tx, p, iam.RecordReadScope); err != nil {
			return err
		}
		remaining := queryPageBytes
		var filesReadable *bool // One file permission check across all searched objects.
		for _, object := range slices.Sorted(t.cat.RecordObjects()) {
			if !t.cat.ObjectUse(object).Visible {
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
			title, err := t.matchTitle(object, q.Search, &plan)
			if errors.Is(err, records.ErrInvalid) {
				continue
			}
			if err != nil {
				return err
			}
			plan.fields = map[string]bool{title: true}
			plan.from += " ORDER BY o.id LIMIT " + addArg(&plan.args, q.Limit-len(page.Items))
			plan.filesReadable = filesReadable
			rows, err := t.loadSelection(object, &plan, false)
			filesReadable = plan.filesReadable
			if err != nil {
				return err
			}
			for _, row := range rows {
				item := records.SearchItem{Object: object, Row: row}
				data, err := json.Marshal(item)
				if err != nil {
					return err
				}
				remaining -= len(data)
				if remaining < 0 {
					return records.ErrQueryTooLarge
				}
				page.Items = append(page.Items, item)
			}
			if len(page.Items) == q.Limit {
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
