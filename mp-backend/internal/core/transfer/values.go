package transfer

import (
	"encoding/json"
	"strings"

	"github.com/shopspring/decimal"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// A legacy entity is shared by every row in the corresponding ZIP section.
// Compile the column map once, including relation keys whose old storage
// name differs from the editable field on the source object.
type valuePlan struct {
	columns   map[string]legacyColumn
	relations map[string]string
}
type legacyColumn struct {
	typ      string
	currency string
	omitNull bool
}

func planValues(c *metadata.Catalog, object string, entity []byte) (valuePlan, error) {
	var p valuePlan
	if c == nil || !c.HasRecordObject(object) {
		return p, records.ErrInvalid
	}
	var source map[string]any
	if entity != nil {
		def, err := jsonutil.ParseObject(entity)
		source, _ = def["fields"].(map[string]any)
		if err != nil || def["key"] != object || def["formatVersion"] != json.Number("2") || source == nil {
			return p, records.ErrInvalid
		}
		p.relations = map[string]string{}
		if raw, exists := def["relations"]; exists {
			relations, ok := raw.(map[string]any)
			if !ok {
				return p, records.ErrInvalid
			}
			seen := map[string]bool{}
			for key, raw := range relations {
				link, _ := raw.(map[string]any)
				field, _ := link["sourceField"].(string)
				if !metadata.ValidResourceKey(key) || !metadata.ValidResourceKey(field) || seen[field] {
					return p, records.ErrInvalid
				}
				p.relations[key] = field
				seen[field] = true
			}
		}
	}
	p.columns = map[string]legacyColumn{}
	keys, _ := c.RecordFields(object)
	for _, key := range keys {
		if key == "tags" {
			continue
		}
		f, ft, ok := c.RecordField(object, key)
		if !ok || ft.Relation != "" {
			continue
		}
		var config map[string]any
		if source != nil {
			src, ok := source[key].(map[string]any)
			if !ok || src["type"] != f.Type {
				continue
			}
			config, _ = src["config"].(map[string]any)
		}
		col := legacyColumn{typ: f.Type}
		if !records.WritableField(c, access.Principal{}, object, key, true) {
			// A physical JSON row includes empty read-only columns. They
			// may stay unset only when creation cannot substitute a value.
			if f.Type == "auto_number" || f.Type == "uuid" || f.Type == "expression" || f.Type == "lookup" || f.Type == "rollup" || f.IsCredential() || f.Settings["defaultValue"] != nil || f.UnconditionallyRequired() || string(f.Settings["systemManaged"]) == "true" {
				continue
			}
			col.omitNull = true
		}
		if f.Type == "currency" {
			var fixed string
			if raw := f.Settings["currency"]; raw != nil && json.Unmarshal(raw, &fixed) != nil {
				return p, records.ErrInvalid
			}
			col.currency = fixed
			if source != nil {
				col.currency, _ = config["currency"].(string)
				if fixed != "" && fixed != col.currency {
					continue
				}
			}
		}
		p.columns[key] = col
	}
	return p, nil
}

func (p valuePlan) convertValues(values map[string]any) (map[string]any, error) {
	out := make(map[string]any, len(values))
	for key, v := range values {
		col, ok := p.columns[key]
		if !ok {
			return nil, records.ErrInvalid
		}
		if col.omitNull {
			if v != nil {
				return nil, records.ErrInvalid
			}
			continue
		}
		if col.typ == "currency" {
			if v == nil {
				out[key+"Value"], out[key+"Currency"] = nil, nil
				continue
			}
			amount, ok := zipDecimal(v)
			if !ok || !fieldtypes.ValidCurrency(col.currency) {
				return nil, records.ErrInvalid
			}
			out[key+"Value"], out[key+"Currency"] = amount, col.currency
			continue
		}
		value, ok := zipValue(col.typ, v)
		if !ok {
			return nil, records.ErrInvalid
		}
		out[key] = value
	}
	return out, nil
}

// PostgreSQL to_jsonb stores numeric columns as numbers. Python json.dumps
// can emit an exponent. Expand it without converting through float64 or
// allocating an unbounded run of zeroes for a malformed exponent.
func zipDecimal(v any) (string, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return "", false
	}
	raw := n.String()
	if len(raw) > fieldtypes.MaxDecimalLength {
		return "", false
	}
	if strings.ContainsAny(raw, "Ee") {
		d, err := decimal.NewFromString(raw)
		if err != nil || d.Exponent() < -fieldtypes.MaxDecimalLength || d.Exponent() > fieldtypes.MaxDecimalLength {
			return "", false
		}
		raw = d.StringFixed(max(0, -d.Exponent()))
	}
	return raw, fieldtypes.ValidDecimal(raw)
}

func zipValue(typ string, v any) (any, bool) {
	if v == nil {
		return nil, true
	}
	switch typ {
	case "short_text", "long_text", "email", "url", "phone", "enum":
		return records.QueryScalar("text", v)
	case "integer", "duration":
		return records.QueryScalar("integer", v)
	case "date", "datetime", "boolean":
		return records.QueryScalar(typ, v)
	case "decimal":
		return zipDecimal(v)
	case "multi_enum", "multi_email", "multi_phone", "multi_url", "string_array", "attachments":
		list, ok := v.([]any)
		// Partial transfers do not own any blobs. Only a full restore
		// can reissue attachment IDs after verifying the original bytes.
		if !ok || typ == "attachments" && len(list) != 0 {
			return nil, false
		}
		seen := map[string]bool{}
		for _, raw := range list {
			s, ok := raw.(string)
			if !ok || strings.ContainsRune(s, 0) {
				return nil, false
			}
			if typ == "multi_enum" {
				if seen[s] {
					return nil, false
				}
				seen[s] = true
			}
		}
		return list, true
	case "rich_text":
		// Legacy ZIP attachment bindings cover image and attachment
		// columns only. They cannot reissue IDs embedded in a document.
		doc := map[string]any{"schemaVersion": document.Version, "doc": v}
		return doc, !localDocument(typ, doc)
	}
	return nil, false
}
