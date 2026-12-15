package web

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"slices"

	"mpcrm/internal/core/records"
)

// Each socket tracks its own authorized projection. Retain no row values
// between reads, even when a later read drops a field or an entire row.
type livePageState struct {
	rows       map[string]livePageEntry
	order      []string
	nextCursor string
	total      int64
	hasTotal   bool
}

type livePageEntry struct {
	hash    [sha256.Size]byte
	columns *livePageColumns
}

// Items replace whole rows. An explicit order replaces membership as well,
// including an empty list when the last visible row disappears. Extend only
// adds keys to values and relatedValues of an unchanged row on reselection.
type livePageDelta struct {
	Items      []json.RawMessage `json:"items"`
	Extend     []records.Row     `json:"extend,omitempty"`
	Order      *[]string         `json:"order,omitempty"`
	Total      *int64            `json:"total,omitempty"`
	NextCursor string            `json:"nextCursor"`
}

func (s *livePageState) update(page records.QueryPage) (*livePageDelta, error) {
	return s.compare(page, false)
}

func (s *livePageState) reselect(page records.QueryPage) (*livePageDelta, error) {
	return s.compare(page, true)
}

func (s *livePageState) compare(page records.QueryPage, reselect bool) (*livePageDelta, error) {
	next := livePageState{
		rows:       make(map[string]livePageEntry, len(page.Items)),
		order:      make([]string, len(page.Items)),
		nextCursor: page.NextCursor,
		hasTotal:   page.Total != nil,
	}
	if page.Total != nil {
		next.total = *page.Total
	}

	// A related value or permission can change without a new root version.
	// Reuse one buffer and copy the encoded bytes only for changed rows.
	items := []json.RawMessage{}
	var extend []records.Row
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	for i := range page.Items {
		row := &page.Items[i]
		buf.Reset()
		if err := encoder.Encode(row); err != nil {
			return nil, err
		}
		data := buf.Bytes()[:buf.Len()-1] // exclude Encoder's trailing newline
		hash := sha256.Sum256(data)
		next.rows[row.ID] = livePageEntry{hash: hash}
		next.order[i] = row.ID
		previous, known := s.rows[row.ID]
		if known && previous.hash == hash {
			continue
		}
		if reselect && known {
			if added, ok := previous.extension(*row); ok {
				extend = append(extend, added)
				continue
			}
		}
		items = append(items, bytes.Clone(data))
	}
	reordered := s.order == nil || !slices.Equal(s.order, next.order)
	sameRows := !reordered && len(items) == 0 && len(extend) == 0
	sameMeta := s.nextCursor == next.nextCursor && s.hasTotal == next.hasTotal && s.total == next.total
	if !reselect && sameRows && sameMeta {
		return nil, nil
	}
	delta := &livePageDelta{Items: items, Extend: extend, NextCursor: next.nextCursor}
	if reordered {
		delta.Order = new(slices.Clone(next.order))
	}
	if next.hasTotal {
		delta.Total = new(next.total)
	}
	if sameRows {
		next.rows, next.order = s.rows, s.order
	} else {
		next.rememberColumns(page.Items)
	}
	*s = next
	return delta, nil
}

// Bound both the number and width of cached layouts when row-level access
// differs across the page. Uncached rows still support full replacements.
const (
	maxLiveColumnSets  = 4
	maxLiveColumnNames = 1024
)

type livePageColumns struct {
	values, related liveNames
}

type liveNames map[string]struct{}

func columnNames(values map[string]any) liveNames {
	names := make(liveNames, len(values))
	for key := range values {
		names[key] = struct{}{}
	}
	return names
}

func (names liveNames) match(values map[string]any) bool {
	if len(names) != len(values) {
		return false
	}
	for key := range names {
		if _, ok := values[key]; !ok {
			return false
		}
	}
	return true
}

func (s *livePageState) rememberColumns(rows []records.Row) {
	var sets []*livePageColumns
	for i := range rows {
		row := &rows[i]
		if len(row.Values)+len(row.RelatedValues) > maxLiveColumnNames {
			continue
		}
		entry := s.rows[row.ID]
		for _, set := range sets {
			if set.values.match(row.Values) && set.related.match(row.RelatedValues) {
				entry.columns = set
				break
			}
		}
		if entry.columns == nil && len(sets) < maxLiveColumnSets {
			entry.columns = &livePageColumns{columnNames(row.Values), columnNames(row.RelatedValues)}
			sets = append(sets, entry.columns)
		}
		s.rows[row.ID] = entry
	}
}

func (names liveNames) split(values map[string]any) (old, added map[string]any) {
	if len(values) == len(names) {
		return values, map[string]any{}
	}
	old = make(map[string]any, len(names))
	added = make(map[string]any, len(values)-len(names))
	for key, value := range values {
		if _, known := names[key]; known {
			old[key] = value
		} else {
			added[key] = value
		}
	}
	return old, added
}

// Restore the old projection on a shallow row copy. Its full hash must
// match, including permissions, images, rules, warnings and version.
func (previous livePageEntry) extension(row records.Row) (records.Row, bool) {
	keys := previous.columns
	if keys == nil {
		return records.Row{}, false
	}
	values := len(row.Values) - len(keys.values)
	related := len(row.RelatedValues) - len(keys.related)
	if values < 0 || related < 0 || values+related == 0 {
		return records.Row{}, false
	}
	added := records.Row{ID: row.ID, Version: row.Version}
	row.Values, added.Values = keys.values.split(row.Values)
	row.RelatedValues, added.RelatedValues = keys.related.split(row.RelatedValues)
	data, err := json.Marshal(&row)
	return added, err == nil && sha256.Sum256(data) == previous.hash
}
