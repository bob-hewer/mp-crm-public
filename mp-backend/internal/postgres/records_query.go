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

func (r *RecordRepository) Query(ctx context.Context, p iam.Principal, object string, q records.Query) (records.QueryPage, error) {
	if q.Limit == 0 {
		q.Limit = 50
	}
	if q.Limit < 1 || q.Limit > 1000 || len(q.Fields) > 1000 || len(q.Sort) > 5 || q.CountOnly && q.Cursor != "" || q.Search != "" && !validSearch(q.Search) {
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
	page := records.QueryPage{Items: []records.Row{}}
	plan := t.baseSelection(object)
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
				return page, records.ErrInvalid
			}
			plan.fields[key] = true
		}
	}
	var predicate string
	var err error
	if q.CandidateField != "" {
		predicate, err = t.candidateFilter(object, q, &plan)
	} else {
		predicate, err = t.queryFilter(object, q.Filter, q.FilterText, &plan)
	}
	if err != nil {
		return page, err
	}
	plan.from += " AND (" + predicate + ")"
	if q.Search != "" {
		if _, err := t.matchTitle(object, q.Search, &plan); err != nil {
			return page, err
		}
	}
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

// The limit bounds rows on the wire. Chunk hydration independently so a large
// requested limit cannot force projection of a thousand wide graphs at once.
func (t *recordTx) readQueryPage(object string, q records.Query, base selection, order queryOrder, pos queryPosition, page records.QueryPage) (records.QueryPage, error) {
	remaining := queryPageBytes
	var size rowSize
	encoder := json.NewEncoder(&size)
	for {
		plan := base
		plan.args = slices.Clone(base.args)
		limit := min(100, q.Limit-len(page.Items))
		order.apply(&plan, pos, limit+1)
		rows, err := t.loadSelection(object, &plan, false)
		if err != nil {
			return page, err
		}
		for i, row := range rows {
			if i == limit {
				break
			}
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
			page.Items = append(page.Items, row)
			pos = queryPosition{ID: row.ID}
			if len(plan.positions) > 0 {
				pos.Values = plan.positions[i]
			}
		}
		if len(rows) <= limit {
			return page, nil
		}
		if len(page.Items) == q.Limit {
			page.NextCursor, err = order.encode(pos)
			return page, err
		}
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
		q.Limit = 20
	}
	if q.Limit < 1 || q.Limit > 100 || !validSearch(q.Search) {
		return records.SearchPage{}, records.ErrInvalid
	}
	page := records.SearchPage{Items: []records.SearchItem{}}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := authorizePrincipal(ctx, t.Tx, p, iam.RecordReadScope); err != nil {
			return err
		}
		remaining := queryPageBytes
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
			title, err := t.matchTitle(object, q.Search, &plan)
			if errors.Is(err, records.ErrInvalid) {
				continue
			}
			if err != nil {
				return err
			}
			plan.fields = map[string]bool{title: true}
			plan.from += " ORDER BY o.id LIMIT " + addArg(&plan.args, q.Limit-len(page.Items))
			rows, err := t.loadSelection(object, &plan, false)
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
