package records

import (
	"encoding/json"
	"math/big"
	"net/mail"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
)

const (
	maxCollectionItems = 2048
	maxDurationSeconds = 315576000
)

type NumericLimits struct {
	Min int64 `json:"min"`
	Max int64 `json:"max"`
}
type ValidationProfile struct {
	Version int `json:"version"`
	Limits  struct {
		Integer  NumericLimits `json:"integer"`
		Duration NumericLimits `json:"duration"`
		Decimal  struct {
			MaxLength int `json:"maxLength"`
		} `json:"decimal"`
		Collection struct {
			MaxItems int `json:"maxItems"`
		} `json:"collection"`
	} `json:"limits"`
}

// EditorValidation describes codec constraints independent of field settings.
func EditorValidation() *ValidationProfile {
	p := &ValidationProfile{Version: 1}
	p.Limits.Integer = NumericLimits{-MaxSafeInteger, MaxSafeInteger}
	p.Limits.Duration = NumericLimits{0, maxDurationSeconds}
	p.Limits.Decimal.MaxLength = fieldtypes.MaxDecimalLength
	p.Limits.Collection.MaxItems = maxCollectionItems
	return p
}

func limitIssue(key, code, param string, value any) *FieldError {
	e := issue(key, code)
	e.Params = map[string]any{param: value}
	return e
}
func (c valueConstraints) countLimit(key string, n int) *FieldError {
	if n > maxCollectionItems {
		return limitIssue(key, "max_items", "maxItems", maxCollectionItems)
	}
	if min, ok := c.integers["minItems"]; ok && int64(n) < min {
		return limitIssue(key, "min_items", "minItems", min)
	}
	if max, ok := c.integers["maxItems"]; ok && int64(n) > max {
		return limitIssue(key, "max_items", "maxItems", max)
	}
	return nil
}

type valueConstraints struct {
	fieldType             string
	required, allowCustom bool
	integers              map[string]int64
	currency              *string
	bounds                []numericLimit
	options               map[string]bool
	dynamicOptions        bool
	restoreInactive       bool
}

type numericLimit struct {
	setting, text string
	value         *big.Rat
}

func constraintsFor(f metadata.Field) valueConstraints {
	c := valueConstraints{fieldType: f.Type, required: f.UnconditionallyRequired(), allowCustom: flag(f, "allowCustomOptions")}
	for _, key := range []string{"minItems", "maxItems", "minLength", "maxLength", "precision"} {
		raw := f.Settings[key]
		if len(raw) == 0 {
			continue
		}
		if n, err := strconv.ParseInt(string(raw), 10, 64); err == nil {
			if c.integers == nil {
				c.integers = make(map[string]int64)
			}
			c.integers[key] = n
		}
	}
	for _, key := range []string{"min", "max"} {
		if f.Settings[key] != nil {
			text, value := f.NumericBound(key)
			c.bounds = append(c.bounds, numericLimit{setting: key, text: text, value: value})
		}
	}
	if raw := f.Settings["currency"]; raw != nil {
		var currency string
		if json.Unmarshal(raw, &currency) == nil {
			c.currency = &currency
		}
	}
	if f.Type == "enum" || f.Type == "multi_enum" {
		var source struct{ Kind string }
		_ = json.Unmarshal(f.Settings["optionSource"], &source)
		// Local option rules run against the complete proposed graph after scalar validation.
		c.dynamicOptions = source.Kind == "catalog" && f.Settings["options"] == nil
		var options []json.RawMessage
		_ = json.Unmarshal(f.Settings["options"], &options)
		c.options = make(map[string]bool, len(options))
		for _, o := range options {
			var key string
			if json.Unmarshal(o, &key) == nil {
				c.options[key] = true
				continue
			}
			var item struct {
				Key    string
				Active *bool
			}
			if json.Unmarshal(o, &item) == nil {
				c.options[item.Key] = item.Active == nil || *item.Active
			}
		}
	}
	return c
}

func (c valueConstraints) checkBounds(key string, n *big.Rat, integer bool) *FieldError {
	for _, bound := range c.bounds {
		if bound.value == nil {
			return issue(key, "invalid_configuration")
		}
		cmp := n.Cmp(bound.value)
		if bound.setting == "min" && cmp < 0 || bound.setting == "max" && cmp > 0 {
			if integer && bound.value.IsInt() {
				return limitIssue(key, bound.setting, bound.setting, bound.value.Num().Int64())
			}
			return limitIssue(key, bound.setting, bound.setting, bound.text)
		}
	}
	return nil
}

// Contact tuples share the scalar codecs. Keep the two wire shapes
// (flattened attributes and collection items) on the same validation path.
func (c valueConstraints) contact(key string, item Item, path string) *FieldError {
	if c.fieldType != "contact" && c.fieldType != "multi_contact" {
		return nil
	}
	kind, _ := item["kind"].(string)
	var e *FieldError
	if kind != "phone" && kind != "email" && kind != "url" {
		e = issue(key, "invalid_contact_kind")
		e.Attribute = key + "Kind"
		if path != "" {
			e.Path = path + "/kind"
		}
		return e
	}
	c.fieldType = kind
	value, e := c.normalizeMember(key, metadata.AttributeTemplate{Role: "value", Kind: "text", Suffix: "Value"}, item["value"], path)
	if e != nil {
		if path != "" {
			e.Path = path + "/value"
		}
		return e
	}
	item["value"] = value
	return nil
}

// NormalizeFieldAtom applies the intrinsic constraints of a single value
// without a catalog field. The caller handles presence and collection size.
func NormalizeFieldAtom(component, kind string, raw any) (any, bool) {
	if raw == nil {
		return nil, false
	}
	a := metadata.AttributeTemplate{Role: "value", Kind: kind}
	value, err := (valueConstraints{fieldType: component}).normalizeMember("", a, raw, "")
	return value, err == nil
}

func (c valueConstraints) normalizeMember(key string, a metadata.AttributeTemplate, raw any, path string) (any, *FieldError) {
	value, ok := scalar(a.Kind, raw)
	var e *FieldError
	if !ok {
		code := "invalid_" + a.Kind
		if a.Kind == "integer" {
			_, code = integerValue(raw)
		}
		e = issue(key, code)
	} else if c.fieldType != "" {
		value, e = c.check(key, a, value)
	}
	if e != nil {
		if attr := key + a.Suffix; attr != key {
			e.Attribute = attr
		}
		e.Path = path
		return nil, e
	}
	return value, nil
}

func (c valueConstraints) check(key string, a metadata.AttributeTemplate, value any) (any, *FieldError) {
	if c.fieldType == "currency" && a.Role == "currency" {
		s, valid := value.(string)
		if !valid || !fieldtypes.ValidCurrency(s) {
			return nil, issue(key, "invalid_currency")
		}
		if c.currency != nil && s != *c.currency {
			return nil, limitIssue(key, "currency", "currency", *c.currency)
		}
		return s, nil
	}
	if c.fieldType == "contact" || c.fieldType == "multi_contact" {
		return value, nil
	}
	// A checklist may be empty, but each submitted item needs a caption.
	if c.fieldType == "checklist" && a.Role == "text" && emptyAtom(value) {
		return nil, issue(key, "required")
	}
	if a.Role != "value" {
		return value, nil
	}
	switch a.Kind {
	case "integer":
		n := value.(int64)
		if c.fieldType == "duration" && (n < 0 || n > maxDurationSeconds) {
			return nil, issue(key, "duration_range")
		}
		if len(c.bounds) != 0 {
			if err := c.checkBounds(key, big.NewRat(n, 1), true); err != nil {
				return nil, err
			}
		}
	case "decimal":
		s := value.(string)
		if idx := strings.IndexByte(s, '.'); idx >= 0 {
			if precision, ok := c.integers["precision"]; ok && int64(len(s)-idx-1) > precision {
				return nil, limitIssue(key, "precision", "precision", precision)
			}
		}
		if len(c.bounds) != 0 {
			n, _ := new(big.Rat).SetString(s)
			if err := c.checkBounds(key, n, false); err != nil {
				return nil, err
			}
		}
	case "text":
		s := value.(string)
		switch c.fieldType {
		case "enum", "multi_enum":
			if c.dynamicOptions {
				return nil, issue(key, "unsupported_option_source")
			}
			active, exists := c.options[s]
			if exists && !active && !c.restoreInactive {
				return nil, issue(key, "option_unavailable")
			}
			if !exists && (!c.allowCustom || !fieldtypes.ValidOption(s)) {
				return nil, issue(key, "unknown_option")
			}
		case "url", "multi_url":
			s = strings.TrimSpace(s)
			u, e := url.ParseRequestURI(s)
			if e != nil || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") {
				return nil, issue(key, "invalid_url")
			}
		case "email", "multi_email":
			s = strings.TrimSpace(s)
			addr, e := mail.ParseAddress(s)
			if e != nil || addr.Name != "" || addr.Address != s {
				return nil, issue(key, "invalid_email")
			}
			split := strings.LastIndexByte(s, '@')
			s = s[:split+1] + strings.ToLower(s[split+1:])
		case "phone", "multi_phone":
			s = strings.TrimSpace(s)
			if !possiblePhone(s) {
				return nil, issue(key, "invalid_phone")
			}
		}
		length := int64(utf8.RuneCountInString(s))
		if min, ok := c.integers["minLength"]; ok && length < min {
			return nil, limitIssue(key, "min_length", "minLength", min)
		}
		if max, ok := c.integers["maxLength"]; ok && length > max {
			return nil, limitIssue(key, "max_length", "maxLength", max)
		}
		return s, nil
	}
	return value, nil
}
