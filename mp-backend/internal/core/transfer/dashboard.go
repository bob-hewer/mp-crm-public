package transfer

import (
	"bytes"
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
	decoder := json.NewDecoder(bytes.NewReader(entityJSON(raw)))
	decoder.UseNumber()
	if decoder.Decode(&src) != nil || len(src.Tabs) < 1 || len(src.Tabs) > 50 {
		return bad
	}
	ids := map[string]bool{}
	tabs := []dashboardTab{}
	start := false
	for tabIndex, tab := range src.Tabs {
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
			loc := WarningLocation{Object: w.Analytics.ObjectKey, Section: "dashboard", Field: w.Analytics.Field, Tab: tabIndex + 1, Widget: i + 1}
			widget, warning := b.dashboardWidget(d.user, w, src.Filters[w.Analytics.ObjectKey], false, loc)
			if warning != "" {
				b.WarnAt(warning, loc)
			}
			if widget == nil {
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

func (b *presentationBuilder) dashboardWidget(user string, w dashboardPlacement, global []any, cardScope bool, loc WarningLocation) (map[string]any, string) {
	src := w.Analytics
	object := DestinationObject(src.ObjectKey)
	// Dashboard widgets have no card scope in v1. A leftover relationField
	// only affected card widgets, and pipeline measures only affected charts and metrics.
	if !b.cat.HasRecordObject(object) {
		return nil, "legacy_dashboard_widget"
	}
	title := strings.TrimSpace(w.Title)
	if title == "" {
		title = object
	}
	if len([]rune(title)) > 200 {
		return nil, "legacy_dashboard_widget"
	}
	result := map[string]any{"id": w.ID, "title": title, "object": object, "x": w.X, "y": int(w.Y * 2), "w": w.Width, "h": int(w.Height * 2)}
	kind := src.Type
	history := (kind == "chart" || kind == "metric") && configured(src.PipelineMetric)
	if history {
		metric, ok := b.pipelineMetric(object, src.PipelineMetric)
		if !ok {
			return nil, "legacy_dashboard_widget"
		}
		result["pipelineMetric"] = metric
	}
	switch kind {
	case "chart":
		kind = map[string]string{"": "horizontal", "column": "bar", "bar": "horizontal", "donut": "donut", "line": "line"}[src.Chart]
		if kind == "" {
			return nil, "legacy_dashboard_widget"
		}
		if history {
			break // Destination stages are the only history chart dimension.
		}
		group := b.tableAttribute(object, src.GroupBy, false)
		_, field, ok := b.listField(object, group)
		if !ok || field.Collection || len(field.Attributes) != 1 ||
			!slices.Contains([]string{"boolean", "text", "integer", "decimal", "date", "datetime"}, field.Attributes[0].Kind) {
			return nil, "legacy_dashboard_widget"
		}
		result["group"] = group
	case "records":
		kind = "list"
		if src.Columns == nil {
			for _, column := range b.listColumns[object] {
				src.Columns = append(src.Columns, column.Field)
			}
		}
		if len(src.Columns) > 0 {
			fields := b.fieldList(object, src.Columns, loc.Section)
			if len(fields) == 0 {
				return nil, "legacy_dashboard_widget"
			}
			kind = "table"
			result["fields"] = fields
		}
	case "metric", "activity":
	default:
		return nil, "legacy_dashboard_widget"
	}
	op := src.Aggregate
	if history || op == "" || src.Type == "records" || src.Type == "activity" {
		op = "count"
	}
	if !slices.Contains([]string{"count", "sum", "avg", "min", "max"}, op) {
		return nil, "legacy_dashboard_widget"
	}
	temporal := false
	if op != "count" {
		key := viewFieldKey(object, src.Field)
		var attribute string
		attribute, temporal = b.aggregateField(object, key, op)
		if attribute == "" {
			return nil, "legacy_dashboard_widget"
		}
		result["field"] = attribute
		field, _, _ := b.cat.RecordField(object, key)
		if field.Type == "currency" {
			result["unit"] = field.Settings["currency"]
		}
	}
	// Do not broaden an aggregate by dropping one of its filters.
	conditions := viewFilter{presentationBuilder: b, object: object}
	filters := slices.Concat(global, src.Filters)
	// The planning adapter merges two v1 objects. Keep the source
	// population in both dashboard and card queries, including drilldown.
	if object == "PlanningResource" {
		op := "ne"
		if src.ObjectKey == "Performer" {
			op = "eq"
		}
		filters = append(filters, map[string]any{"field": "kind", "op": op, "value": "person"})
	}
	filter, valid := conditions.group("and", filters)
	if !valid || b.viewLinks[src.PresetID] {
		return nil, "legacy_dashboard_filter"
	}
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
			return nil, "legacy_dashboard_filter"
		}
	}
	if len(filter) > 0 {
		if !conditions.valid(filter, cardScope) {
			return nil, "legacy_dashboard_filter"
		}
		result["filter"] = filter
	}
	if history {
		result["kind"] = kind
	} else if temporal && src.Type == "chart" {
		// Calendar values are not numeric heights or slice sizes. Retain the
		// grouped query and its drilldown as a summary with one measure.
		result["kind"] = "summary"
		result["summary"] = map[string]any{
			"groupBy":  []any{result["group"]},
			"measures": []any{map[string]any{"op": op, "field": result["field"]}},
		}
		delete(result, "group")
		delete(result, "field")
		b.WarnAt("legacy_dashboard_chart_table", loc)
	} else {
		result["kind"], result["op"] = kind, op
	}
	if w.HideTitle {
		result["hideTitle"] = true
	}
	if src.Type != "metric" {
		return result, ""
	}
	style := func(key string) {
		loc.Setting = key
		b.WarnAt("legacy_dashboard_style", loc)
	}
	// Vue defaulted to left, while native dashboard metrics are centered.
	result["alignment"] = "left"
	switch src.Alignment {
	case "", "left":
	case "center", "right":
		result["alignment"] = src.Alignment
	default:
		style("alignment")
	}
	if src.TextColor != "" {
		if menuColor.MatchString(src.TextColor) {
			result["textColor"] = src.TextColor
		} else {
			style("textColor")
		}
	}
	return result, ""
}
