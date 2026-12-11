package metadata

import (
	"encoding/json"
	"fmt"
	"math/big"
	"slices"

	"mpcrm/internal/core/fieldtypes"
)

// Field limits apply together. Checking each setting's JSON shape alone could
// publish an interval no record value can satisfy.
func validateValueLimits(f Field, t FieldType) error {
	// Record constraints apply numeric bounds to the value role, including
	// when a custom type supplies the integer codec.
	integerValue := slices.ContainsFunc(t.Attributes, func(a AttributeTemplate) bool {
		return a.Role == "value" && a.Kind == "integer"
	})
	for _, pair := range [][2]string{{"min", "max"}, {"minLength", "maxLength"}, {"minItems", "maxItems"}} {
		var bounds [2]*big.Rat
		for i, key := range pair {
			raw := f.Settings[key]
			if raw == nil {
				continue
			}
			kind := t.Settings[key].Kind
			if kind != "integer" && kind != "decimalBound" {
				continue
			}
			value := string(raw)
			if raw[0] == '"' {
				if err := json.Unmarshal(raw, &value); err != nil {
					return err
				}
			}
			if !fieldtypes.ValidDecimal(value) {
				return AtSourcePath("/"+key, InvalidSetting("invalid_bound", nil, fmt.Errorf("invalid %s bound", key)))
			}
			n, _ := new(big.Rat).SetString(value)
			if integerValue && (key == "min" || key == "max") && new(big.Rat).Abs(n).Cmp(big.NewRat(fieldtypes.MaxSafeInteger, 1)) > 0 {
				return AtSourcePath("/"+key, InvalidSetting("value_out_of_range", map[string]any{"min": -fieldtypes.MaxSafeInteger, "max": fieldtypes.MaxSafeInteger},
					fmt.Errorf("%s exceeds the supported integer range", key)))
			}
			bounds[i] = n
		}
		if bounds[0] != nil && bounds[1] != nil && bounds[0].Cmp(bounds[1]) > 0 {
			return InvalidSetting("inverted_range", map[string]any{"minSetting": pair[0], "maxSetting": pair[1]},
				fmt.Errorf("%w: %s exceeds %s", ambiguousSource, pair[0], pair[1]))
		}
	}
	if f.Type == "currency" && f.Settings["currency"] != nil {
		var cur string
		_ = json.Unmarshal(f.Settings["currency"], &cur)
		if !fieldtypes.ValidCurrency(cur) {
			return AtSourcePath("/currency", InvalidSetting("invalid_currency", nil, fmt.Errorf("currency must be a three-letter uppercase code")))
		}
	}
	return nil
}
