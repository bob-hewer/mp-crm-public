package postgres

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"

	"mpcrm/internal/core/records"
)

// Keep the persisted browser contract aligned with viewDisplay. Local
// workspace migrations (old palette formats, favorite IDs) stay client-side.
var displayField = regexp.MustCompile(`^[a-z][A-Za-z0-9]{0,127}$`)

func displayKey(v any) bool {
	s, ok := v.(string)
	return ok && displayField.MatchString(s)
}

func validDisplayPath(v any) bool {
	s, ok := v.(string)
	first, second, linked := strings.Cut(s, ".")
	return ok && displayKey(first) && (!linked || displayKey(second))
}

func displayStrings(v any, min, max int, nullable, paths bool) bool {
	list, ok := v.([]any)
	if !ok || len(list) < min || max > 0 && len(list) > max {
		return false
	}
	for _, item := range list {
		if _, ok := item.(string); !ok && !(nullable && item == nil) || paths && !validDisplayPath(item) {
			return false
		}
	}
	return true
}

func displayChoice(v any, choices ...string) bool {
	s, ok := v.(string)
	return ok && slices.Contains(choices, s)
}

func displayMeasure(v any) bool {
	return displayChoice(v, "sum", "avg", "min", "max", "count")
}

func displayLength(v any, max int) bool {
	s, ok := v.(string)
	return ok && len(utf16.Encode([]rune(s))) <= max
}

func validDisplaySetting(key string, value any) bool {
	obj, object := value.(map[string]any)
	switch key {
	case "mode":
		return displayChoice(value, "table", "list", "gallery", "board", "analytics", "calendar")
	case "visibleFields":
		return displayStrings(value, 1, 1000, false, true)
	case "extra":
		return displayStrings(value, 0, 0, false, true)
	case "hidden":
		return displayStrings(value, 0, 0, true, false)
	case "laneOrder":
		return displayStrings(value, 0, 1001, true, false)
	case "createInOptions":
		return displayStrings(value, 0, 1000, false, false)
	case "quickEntryHidden":
		return displayStrings(value, 0, 1001, false, false)
	case "layout":
		return displayChoice(value, "singleLine", "twoLines")
	case "lines":
		return displayChoice(value, "oneLine", "twoLines", "fourLines")
	case "image":
		return displayChoice(value, "avatar", "cover", "none")
	case "format":
		return displayChoice(value, "portrait", "square")
	case "listFields":
		if !displayStrings(obj["top"], 0, 2, false, true) || !displayStrings(obj["bottom"], 0, 2, false, true) {
			return false
		}
		for k, v := range obj {
			switch k {
			case "top", "bottom":
			case "detail":
				if v != nil && !validDisplayPath(v) {
					return false
				}
			case "badge", "endBadge":
				if v != nil && !displayKey(v) {
					return false
				}
			case "image":
				if !validDisplaySetting(k, v) {
					return false
				}
			default:
				return false
			}
		}
		return true
	case "listGroupBy", "listGroupSum", "parentField":
		return value == nil || displayKey(value)
	case "locked", "standaloneBoard", "colorColumns", "quickEntry":
		_, ok := value.(bool)
		return ok
	case "groupBy":
		return displayKey(value)
	case "boardOrder":
		return displayChoice(value, "manual", "automatic")
	case "boardPipeline":
		return displayLength(value, 128)
	case "boardTotal":
		return value == nil || len(obj) == 2 && displayKey(obj["field"]) && displayMeasure(obj["op"])
	case "totals":
		for k, v := range obj {
			if !displayKey(k) || !displayMeasure(v) {
				return false
			}
		}
		return object
	case "calendar":
		for k, v := range obj {
			if !displayChoice(k, "startField", "endField", "titleField", "colorField", "allDayField", "durationField") || !displayKey(v) {
				return false
			}
		}
		return obj["startField"] != nil
	case "display":
		first, _ := obj["startHour"].(json.Number)
		start, a := first.Int64()
		last, _ := obj["endHour"].(json.Number)
		end, b := last.Int64()
		if a != nil || b != nil || start < 0 || start >= end || end > 24 || !displayChoice(obj["period"], "month", "week", "day", "schedule", "year") {
			return false
		}
		if height, supplied := obj["allDayHeight"]; supplied {
			n, _ := height.(json.Number)
			h, err := n.Int64()
			return len(obj) == 4 && err == nil && h >= 24 && h <= 600
		}
		return len(obj) == 3
	case "analyticsBy":
		return value == "$all" || displayKey(value)
	case "measure":
		return value == "$count" || displayKey(value)
	case "summary":
		return value == nil || validDisplaySummary(obj)
	}
	return false
}

func validDisplaySummary(summary map[string]any) bool {
	if len(summary) != 2 || !displayStrings(summary["groupBy"], 0, 4, false, false) {
		return false
	}
	for i, key := range summary["groupBy"].([]any) {
		if key == "" || slices.Contains(summary["groupBy"].([]any)[:i], key) {
			return false
		}
	}
	measures, ok := summary["measures"].([]any)
	if !ok || len(measures) < 1 || len(measures) > 16 {
		return false
	}
	for _, raw := range measures {
		m, _ := raw.(map[string]any)
		n := 1
		if !displayMeasure(m["op"]) {
			return false
		}
		if m["op"] != "count" {
			if f, _ := m["field"].(string); f == "" {
				return false
			}
			n++
		}
		if unit, present := m["unit"]; present {
			if !displayLength(unit, 80) {
				return false
			}
			n++
		}
		if len(m) != n {
			return false
		}
	}
	return true
}

func displayColors(value any) ([]string, error) {
	color, _ := value.(map[string]any)
	switch color["mode"] {
	case "none":
		if len(color) == 1 {
			return nil, nil
		}
	case "field":
		if len(color) == 2 && displayKey(color["field"]) {
			return nil, nil
		}
	case "rules":
		rules, _ := color["rules"].([]any)
		if len(color) != 2 || len(rules) == 0 || len(rules) > 16 {
			return nil, records.ErrInvalid
		}
		ids := make([]string, 0, len(rules))
		for _, raw := range rules {
			rule, _ := raw.(map[string]any)
			id, _ := rule["view"].(string)
			tone, _ := rule["tone"].(map[string]any)
			if len(rule) != 2 || !records.ValidID(id) || len(tone) != 2 ||
				!displayChoice(tone["palette"], "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose", "slate", "gray", "zinc", "neutral", "stone", "mauve", "olive", "mist", "taupe") ||
				!displayChoice(tone["shade"], "white", "50", "100", "200", "300", "400", "500", "600", "700", "800", "900", "950", "black") {
				return nil, records.ErrInvalid
			}
			ids = append(ids, id)
		}
		return ids, nil
	}
	return nil, records.ErrInvalid
}
