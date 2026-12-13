package bulk

import (
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Check exact spelling and reject explicit nulls before decoding into structs.
// encoding/json alone accepts folded keys, missing indexes and repeated keys.
func sheetKeys(obj map[string]any, allowed ...string) bool {
	for k, v := range obj {
		if v == nil || !slices.Contains(allowed, k) {
			return false
		}
	}
	return true
}

func ParseSheetInput(raw []byte) (SheetInput, error) {
	var q SheetInput
	doc, err := jsonutil.ParseObject(raw)
	if err != nil || len(raw) > MaxBytes || !sheetKeys(doc, "object", "format", "legacy", "encoding", "delimiter", "timeZone", "batchSize", "skipAutomations", "mapping", "digest") || json.Unmarshal(raw, &q) != nil {
		return q, jobs.ErrInvalid
	}
	if !metadata.ValidObjectKey(q.Object) || q.Format != "csv" && q.Format != "xlsx" || len(q.Mapping) > maxSheetColumns {
		return q, jobs.ErrInvalid
	}
	if doc["batchSize"] == nil {
		q.BatchSize = records.DefaultPageSize
	}
	if q.BatchSize < 1 || q.BatchSize > records.MaxRequestRecords {
		return q, jobs.ErrInvalid
	}
	if q.TimeZone == "" {
		q.TimeZone = "UTC"
	}
	if q.TimeZone == "Local" || len(q.TimeZone) > 100 {
		return q, jobs.ErrInvalid
	}
	if _, err := time.LoadLocation(q.TimeZone); err != nil {
		return q, jobs.ErrInvalid
	}
	seen, used := map[int]bool{}, map[string]bool{}
	for i, m := range q.Mapping {
		mapping, _ := doc["mapping"].([]any)[i].(map[string]any)
		if !sheetKeys(mapping, "column", "field", "target", "newField") || mapping["column"] == nil || m.Column < 0 || m.Column >= maxSheetColumns || seen[m.Column] || used[m.Field] || !metadata.ValidResourceKey(m.Field) || m.Target != "" && !metadata.ValidObjectKey(m.Target) {
			return q, jobs.ErrInvalid
		}
		seen[m.Column], used[m.Field] = true, true
		if n := m.NewField; n != nil {
			item, _ := mapping["newField"].(map[string]any)
			if !sheetKeys(item, "type", "label") || strings.TrimSpace(n.Label) == "" || utf8.RuneCountInString(n.Label) > 255 || m.Target != "" {
				return q, jobs.ErrInvalid
			}
			switch n.Type {
			case "short_text", "long_text", "integer", "duration", "decimal", "boolean", "date", "datetime", "url", "phone", "email", "string_array":
			default:
				return q, jobs.ErrInvalid
			}
		}
	}
	return q, nil
}

// Spreadsheet serial dates have no offset. A local wall time during a clock
// change either names two instants or none. Require an explicit offset then.
func sheetDate(raw, kind string, zone *time.Location, excel, date1904 bool) (string, bool) {
	raw = strings.TrimSpace(raw)
	if excel {
		if n, err := strconv.ParseFloat(raw, 64); err == nil {
			if math.IsNaN(n) || n < 0 || n > 2958465.999999 || !date1904 && int(n) == 60 {
				return "", false
			}
			tm, err := excelize.ExcelDateToTime(n, date1904)
			if err != nil {
				return "", false
			}
			raw = tm.Format("2006-01-02T15:04:05.999999")
		}
	}
	if len(raw) >= 10 && raw[2] == '.' && raw[5] == '.' {
		raw = raw[6:10] + "-" + raw[3:5] + "-" + raw[:2] + raw[10:]
	}
	if len(raw) < 10 {
		return "", false
	}
	if len(raw) > 10 && raw[10] == ' ' {
		raw = raw[:10] + "T" + raw[11:]
	}
	if len(raw) == 10 {
		raw += "T00:00:00"
	} else if len(raw) == 16 {
		raw += ":00"
	}
	if value, ok := records.QueryScalar("datetime", raw); ok {
		if kind == "date" {
			return raw[:10], true
		}
		return value.(string), true
	}
	// Parse the components against the same timestamp grammar as writes.
	if _, ok := records.QueryScalar("datetime", raw+"Z"); !ok {
		return "", false
	}
	local, err := time.ParseInLocation("2006-01-02T15:04:05", raw, zone)
	if err != nil {
		return "", false
	}
	if kind == "date" {
		return raw[:10], true
	}
	wall, err := time.Parse("2006-01-02T15:04:05", raw)
	if err != nil {
		return "", false
	}
	var match time.Time
	for _, d := range []time.Duration{-24 * time.Hour, 0, 24 * time.Hour} {
		_, off := local.Add(d).Zone()
		candidate := wall.Add(-time.Duration(off) * time.Second)
		_, active := candidate.In(zone).Zone()
		if off != active {
			continue
		}
		if !match.IsZero() && !match.Equal(candidate) {
			return "", false
		}
		match = candidate
	}
	if match.IsZero() {
		return "", false
	}
	return match.UTC().Format(time.RFC3339Nano), true
}

func sheetArray(raw string) ([]any, bool) {
	if strings.HasPrefix(strings.TrimSpace(raw), "[") {
		value, err := jsonutil.ParseValue([]byte(raw))
		list, ok := value.([]any)
		return list, err == nil && ok
	}
	return []any{raw}, true
}

func (q SheetInput) putScalar(dst map[string]any, key string, f records.FieldDescription, raw string, zone *time.Location) string {
	if f.Multiple {
		items, ok := sheetArray(raw)
		if !ok {
			return "expected_array"
		}
		dst[key] = items
		return ""
	}
	if len(f.Attributes) == 0 {
		return "unknown_attribute"
	}
	// The old application stored a monetary amount in one column. The
	// destination must provide the unit. Never pick a default currency.
	if f.Type == "currency" && !strings.HasPrefix(strings.TrimSpace(raw), "{") {
		var currency string
		if json.Unmarshal(f.Settings["currency"], &currency) != nil || !fieldtypes.ValidCurrency(currency) {
			return "invalid_currency"
		}
		dst[key+"Currency"] = currency
		s := strings.TrimSpace(raw)
		if strings.HasPrefix(s, "'-") {
			s = s[1:]
		}
		dst[key+"Value"] = s
		return ""
	}
	if len(f.Attributes) > 1 {
		item, err := jsonutil.ParseObject([]byte(raw))
		if err != nil || len(item) != len(f.Attributes) {
			return "incomplete_value"
		}
		for _, attr := range f.Attributes {
			v, ok := item[attr.Role]
			if !ok {
				return "missing_attribute"
			}
			dst[attr.Key] = v
		}
		return ""
	}
	attr := f.Attributes[0]
	var value any = raw
	switch attr.Kind {
	case "integer", "decimal":
		s := strings.TrimSpace(raw)
		if strings.HasPrefix(s, "'-") {
			s = s[1:]
		}
		if !fieldtypes.ValidDecimal(s) {
			return "invalid_" + attr.Kind
		}
		value = json.Number(s)
	case "date", "datetime":
		s, ok := sheetDate(raw, attr.Kind, zone, q.Format == "xlsx", q.date1904)
		if !ok {
			return "invalid_" + attr.Kind
		}
		value = s
	case "boolean":
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "true", "1", "да":
			value = true
		case "false", "0", "нет":
			value = false
		default:
			return "invalid_boolean"
		}
	case "json":
		v, err := jsonutil.ParseValue([]byte(raw))
		if err != nil {
			return "invalid_json"
		}
		if f.Type == "rich_text" && q.Legacy {
			v = map[string]any{"schemaVersion": document.Version, "doc": v}
		}
		value = v
	case "text":
		// Only remove a formula escape where an apostrophe cannot be data.
		if f.Type == "phone" && strings.HasPrefix(raw, "'+") {
			value = raw[1:]
		}
	}
	dst[attr.Key] = value
	return ""
}
