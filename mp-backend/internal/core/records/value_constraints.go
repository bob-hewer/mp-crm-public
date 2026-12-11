package records

import (
	"encoding/json"
	"math/big"
	"net/mail"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
)

const maxCollectionItems = 2048

var phoneNumber = regexp.MustCompile(`^\+[1-9][0-9]{1,14}$`)

func intSetting(f metadata.Field, key string) (int64, bool) {
	raw := f.Settings[key]
	if raw == nil {
		return 0, false
	}
	n, e := strconv.ParseInt(string(raw), 10, 64)
	return n, e == nil
}
func limitIssue(key, code, param string, value any) *FieldError {
	e := issue(key, code)
	e.Params = map[string]any{param: value}
	return e
}
func countLimit(key string, f metadata.Field, n int) *FieldError {
	if n > maxCollectionItems {
		return limitIssue(key, "max_items", "maxItems", maxCollectionItems)
	}
	if min, ok := intSetting(f, "minItems"); ok && int64(n) < min {
		return limitIssue(key, "min_items", "minItems", min)
	}
	if max, ok := intSetting(f, "maxItems"); ok && int64(n) > max {
		return limitIssue(key, "max_items", "maxItems", max)
	}
	return nil
}

type valueConstraints struct {
	f              metadata.Field
	options        map[string]bool
	dynamicOptions bool
}

func constraintsFor(f metadata.Field) valueConstraints {
	c := valueConstraints{f: f}
	if f.Type == "enum" || f.Type == "multi_enum" {
		var source struct{ Kind string }
		_ = json.Unmarshal(f.Settings["optionSource"], &source)
		var rules []json.RawMessage
		_ = json.Unmarshal(f.Settings["optionRules"], &rules)
		c.dynamicOptions = source.Kind == "catalog" || len(rules) > 0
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

func (c valueConstraints) normalizeMember(key string, a metadata.AttributeTemplate, raw any, path string) (any, *FieldError) {
	value, ok := scalar(a.Kind, raw)
	var e *FieldError
	if !ok {
		code := "invalid_" + a.Kind
		if a.Kind == "integer" {
			_, code = integerValue(raw)
		}
		e = issue(key, code)
	} else if c.f.Type != "" {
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
	f := c.f
	if f.Type == "currency" && a.Role == "currency" {
		s, valid := value.(string)
		if !valid || !fieldtypes.ValidCurrency(s) {
			return nil, issue(key, "invalid_currency")
		}
		var currency string
		if json.Unmarshal(f.Settings["currency"], &currency) == nil && s != currency {
			return nil, limitIssue(key, "currency", "currency", currency)
		}
		return s, nil
	}
	if a.Role != "value" {
		return value, nil
	}
	switch a.Kind {
	case "integer":
		n := value.(int64)
		if f.Type == "duration" && (n < 0 || n > 315576000) {
			return nil, issue(key, "duration_range")
		}
		if min, ok := intSetting(f, "min"); ok && n < min {
			return nil, limitIssue(key, "min", "min", min)
		}
		if max, ok := intSetting(f, "max"); ok && n > max {
			return nil, limitIssue(key, "max", "max", max)
		}
	case "decimal":
		s := value.(string)
		if idx := strings.IndexByte(s, '.'); idx >= 0 {
			if precision, ok := intSetting(f, "precision"); ok && int64(len(s)-idx-1) > precision {
				return nil, limitIssue(key, "precision", "precision", precision)
			}
		}
		if f.Settings["min"] != nil || f.Settings["max"] != nil {
			n, _ := new(big.Rat).SetString(s)
			for _, prop := range []string{"min", "max"} {
				raw := f.Settings[prop]
				if raw == nil {
					continue
				}
				bound := string(raw)
				if raw[0] == '"' {
					_ = json.Unmarshal(raw, &bound)
				}
				if !fieldtypes.ValidDecimal(bound) {
					return nil, issue(key, "invalid_configuration")
				}
				b, _ := new(big.Rat).SetString(bound)
				cmp := n.Cmp(b)
				if prop == "min" && cmp < 0 || prop == "max" && cmp > 0 {
					return nil, limitIssue(key, prop, prop, bound)
				}
			}
		}
	case "text":
		s := value.(string)
		switch f.Type {
		case "enum", "multi_enum":
			if c.dynamicOptions {
				return nil, issue(key, "unsupported_option_source")
			}
			active, exists := c.options[s]
			if exists && !active {
				return nil, issue(key, "option_unavailable")
			}
			if !exists && (!flag(f, "allowCustomOptions") || !fieldtypes.ValidOption(s)) {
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
			if !phoneNumber.MatchString(s) {
				return nil, issue(key, "invalid_phone")
			}
		}
		length := int64(utf8.RuneCountInString(s))
		if min, ok := intSetting(f, "minLength"); ok && length < min {
			return nil, limitIssue(key, "min_length", "minLength", min)
		}
		if max, ok := intSetting(f, "maxLength"); ok && length > max {
			return nil, limitIssue(key, "max_length", "maxLength", max)
		}
		return s, nil
	}
	return value, nil
}
