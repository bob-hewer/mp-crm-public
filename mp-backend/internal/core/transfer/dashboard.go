package transfer

import (
	"encoding/json"
	"math"
	"slices"
	"strings"
)

type dashboardTab struct {
	ID      string           `json:"id"`
	Title   string           `json:"title"`
	Widgets []map[string]any `json:"widgets"`
}

type dashboardPlacement struct {
	ID, Kind, Title string
	X, Width        int
	Y, Height       float64
	HideTitle       bool
	Analytics       struct {
		Type, ObjectKey, Aggregate, Field, GroupBy, Chart, Legend, PresetID, RelationField, TextColor, Alignment string
		Columns                                                                                                  []string
		Filters                                                                                                  []any
		PipelineMetric                                                                                           json.RawMessage
	}
}

// The old dashboard stored coordinates in half-height increments. Convert
// both axes of the vertical placement to integer rows in the current grid.
func (b *presentationBuilder) dashboard(d *display, raw any) error {
	var src struct {
		StartTab string
		Filters  map[string][]any
		Tabs     []struct {
			ID, Title string
			Widgets   []dashboardPlacement
		}
	}
	bad := SectionError("legacy_preference")
	if json.Unmarshal(entityJSON(raw), &src) != nil || len(src.Tabs) < 1 || len(src.Tabs) > 50 {
		return bad
	}
	ids := map[string]bool{}
	tabs := []dashboardTab{}
	start := false
	for _, tab := range src.Tabs {
		if tab.ID == "" || ids[tab.ID] || strings.TrimSpace(tab.Title) == "" || len([]rune(tab.Title)) > 200 || len(tab.Widgets) > 100 {
			return bad
		}
		ids[tab.ID] = true
		start = start || tab.ID == src.StartTab
		next := dashboardTab{tab.ID, tab.Title, []map[string]any{}}
		for i, w := range tab.Widgets {
			if w.ID == "" || ids[w.ID] || w.Kind != "analytics" || w.X < 0 || w.Width < 1 || w.Width > 12 || w.X > 12-w.Width ||
				w.Y < 0 || w.Y > 9999 || math.Trunc(w.Y*2) != w.Y*2 || w.Height < 0.5 || w.Height > 100 || math.Trunc(w.Height*2) != w.Height*2 {
				return bad
			}
			ids[w.ID] = true
			for _, prev := range tab.Widgets[:i] {
				if w.X < prev.X+prev.Width && prev.X < w.X+w.Width && w.Y < prev.Y+prev.Height && prev.Y < w.Y+w.Height {
					return bad
				}
			}
			widget := b.dashboardWidget(d.user, w, src.Filters[w.Analytics.ObjectKey])
			if widget == nil {
				b.warn("legacy_view")
				continue
			}
			next.Widgets = append(next.Widgets, widget)
		}
		tabs = append(tabs, next)
	}
	if !start {
		return bad
	}
	d.workspace["dashboard"] = entityJSON(map[string]any{"tabs": tabs, "startTab": src.StartTab})
	return nil
}

func (b *presentationBuilder) dashboardWidget(user string, w dashboardPlacement, global []any) map[string]any {
	src := w.Analytics
	object := DestinationObject(src.ObjectKey)
	if !b.cat.HasRecordObject(object) || configured(src.PipelineMetric) || src.RelationField != "" {
		return nil
	}
	title := strings.TrimSpace(w.Title)
	if title == "" {
		title = object
		b.warn("legacy_widget")
	}
	if len([]rune(title)) > 200 {
		return nil
	}
	if w.HideTitle || src.TextColor != "" || src.Alignment != "" || src.Legend == "below" {
		b.warn("legacy_widget")
	}
	result := map[string]any{"id": w.ID, "title": title, "object": object, "x": w.X, "y": int(w.Y * 2), "w": w.Width, "h": int(w.Height * 2)}
	kind := src.Type
	switch kind {
	case "chart":
		kind = map[string]string{"": "horizontal", "column": "bar", "bar": "horizontal", "donut": "donut", "line": "line"}[src.Chart]
		group := b.fieldKey(object, src.GroupBy)
		if kind == "" || group == "" {
			return nil
		}
		result["group"] = group
	case "records":
		kind = "list"
		if len(src.Columns) > 0 {
			fields := b.fieldList(object, src.Columns)
			if len(fields) == 0 {
				return nil
			}
			kind = "table"
			result["fields"] = fields
		}
	case "metric", "activity":
	default:
		return nil
	}
	op := src.Aggregate
	if op == "" {
		op = "count"
	}
	if !slices.Contains([]string{"count", "sum", "avg", "min", "max"}, op) {
		return nil
	}
	if op != "count" {
		key := b.fieldKey(object, src.Field)
		_, t, ok := b.cat.RecordField(object, key)
		if !ok {
			return nil
		}
		for _, attr := range t.Attributes {
			if attr.Role == "value" && (attr.Kind == "integer" || attr.Kind == "decimal") {
				result["field"] = key + attr.Suffix
				break
			}
		}
		if result["field"] == nil {
			return nil
		}
	}
	result["kind"], result["op"] = kind, op
	filter, valid := oldConditions(object, "and", slices.Concat(global, src.Filters))
	if !valid {
		return nil
	} // Never broaden a dashboard query by ignoring its filter.
	if src.PresetID != "" {
		found := false
		for _, view := range b.Views {
			if view.ID != src.PresetID || view.Object != object || view.Owner != "" && view.Owner != user {
				continue
			}
			found = true
			if len(filter) == 0 {
				filter = view.Spec.Filter
			} else if len(view.Spec.Filter) > 0 {
				filter = entityJSON(map[string]any{"op": "and", "args": []json.RawMessage{filter, view.Spec.Filter}})
			}
			break
		}
		if !found {
			return nil
		}
	}
	if len(filter) > 0 {
		result["filter"] = filter
	}
	return result
}
