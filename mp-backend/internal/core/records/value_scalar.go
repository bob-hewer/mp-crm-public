package records

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
)

var timestampPattern = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6}0*)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)

func scalar(kind string, value any) (any, bool) {
	if value == nil {
		return nil, true
	}
	switch kind {
	case "text":
		s, ok := value.(string)
		return s, ok && utf8.ValidString(s) && !strings.ContainsRune(s, 0)
	case "uuid":
		s, ok := value.(string)
		return s, ok && ValidID(s)
	case "date", "datetime":
		s, ok := value.(string)
		layout := time.DateOnly
		if kind == "datetime" {
			layout = time.RFC3339Nano
			if !timestampPattern.MatchString(s) {
				return nil, false
			}
		}
		ts, e := time.Parse(layout, s)
		if !ok || e != nil || ts.Year() < 1 {
			return nil, false
		}
		if kind == "datetime" {
			ts = ts.UTC()
			if ts.Year() < 1 || ts.Year() > 9999 {
				return nil, false
			}
			return ts.Format(time.RFC3339Nano), true
		}
		return s, true
	case "integer":
		return safeInteger(value)
	case "decimal":
		s, ok := value.(string)
		if n, number := value.(json.Number); number {
			s = n.String()
			ok = true
		}
		return s, ok && fieldtypes.ValidDecimal(s)
	case "boolean":
		v, ok := value.(bool)
		return v, ok
	case "json":
		return copyJSONValue(value, 0, true)
	}
	return nil, false
}
