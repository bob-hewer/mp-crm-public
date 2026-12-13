package metadata

import (
	"encoding/json"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/fieldtypes"
)

func (c *Catalog) numberTag(object, key string, f Field) (formula.NumberTag, error) {
	var out formula.NumberTag
	var settings struct {
		Source *string
		Start  *int64
		Tags   []struct {
			ID, Kind string
			Digits   *int
		}
	}
	if err := json.Unmarshal(f.Settings["expressionTemplate"], &settings); err != nil {
		return out, err
	}
	for _, tag := range settings.Tags {
		if tag.Kind != "number" {
			continue
		}
		if out.Tag != "" || !validIdentifier(tag.ID, fieldName) || settings.Source == nil {
			return out, formula.ErrInvalid
		}
		for _, attr := range c.attributes[object] {
			if attr.Key == tag.ID || attr.Field == tag.ID {
				return out, formula.ErrInvalid
			}
		}
		out = formula.NumberTag{Tag: tag.ID, Field: key, Start: 1, Digits: 6}
		if settings.Start != nil {
			out.Start = *settings.Start
		}
		if tag.Digits != nil {
			out.Digits = *tag.Digits
		}
		if out.Start < 0 || out.Start > fieldtypes.MaxSafeInteger || out.Digits < 1 || out.Digits > 19 {
			return out, formula.ErrInvalid
		}
	}
	return out, nil
}
