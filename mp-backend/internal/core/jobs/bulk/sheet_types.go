package bulk

import (
	"strings"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
)

type SheetColumnPreview struct {
	Column        int    `json:"column"`
	SuggestedType string `json:"suggestedType"`
	TargetType    string `json:"targetType,omitempty"`
}

// Suggestions describe the first few nonempty cells in the sample. Never
// silently select a conversion or publish a field from a guessed type.
func (plan *sheetPlan) describeColumns() {
	p := plan.preview
	for i := range p.Headers {
		c := SheetColumnPreview{Column: i}
		for _, row := range p.Sample {
			if row[i] == "" {
				continue
			}
			t := suggestSheetType(row[i], plan.zone)
			switch {
			case c.SuggestedType == "" || t == c.SuggestedType:
				c.SuggestedType = t
			case c.SuggestedType == "long_text" || t == "long_text":
				c.SuggestedType = "long_text"
			case c.SuggestedType == "integer" && t == "decimal" || c.SuggestedType == "decimal" && t == "integer":
				c.SuggestedType = "decimal"
			default:
				c.SuggestedType = "short_text"
			}
		}
		if c.SuggestedType == "" {
			c.SuggestedType = "short_text"
		}
		p.Columns = append(p.Columns, c)
	}
	for _, m := range plan.input.Mapping {
		p.Columns[m.Column].TargetType = plan.schema.Fields[m.Field].Type
	}
}

func suggestSheetType(s string, zone *time.Location) string {
	if strings.ContainsAny(s, "\r\n") || utf8.RuneCountInString(s) > 255 {
		return "long_text"
	}
	switch strings.ToLower(s) {
	case "да", "нет", "true", "false":
		return "boolean"
	}
	if fieldtypes.ValidDecimal(s) {
		if strings.Contains(s, ".") {
			return "decimal"
		}
		return "integer"
	}
	if len(s) == 10 {
		if _, ok := sheetDate(s, "date", zone, false, false); ok {
			return "date"
		}
	} else if _, ok := sheetDate(s, "datetime", zone, false, false); ok {
		return "datetime"
	}
	return "short_text"
}
