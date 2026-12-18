package postgres

import (
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Convert only caller-supplied v1 values. Browser selections, graph hooks,
// pipeline actions and existing rows all use the catalog's internal keys.
func (t *recordTx) prepareTagNames(object string, values map[string]any, write bool) (map[string]any, *records.TagCatalog, error) {
	if t.actor.KeyID == "" {
		return values, nil, nil
	}
	field := t.cat.TagField(object)
	raw, supplied := values[field]
	if field == "" || !supplied {
		return values, nil, nil
	}
	if err := t.allow(object, "read"); err != nil {
		return nil, nil, err
	}
	access := t.decisions[object]
	if !records.ReadableField(t.cat, t.actor, object, field) || !access.PermitsValue("read", metadata.AnyScope, field, field) ||
		write && !access.Permits("create", metadata.AnyScope, field) && !access.Permits("update", metadata.AnyScope, field) {
		return nil, nil, records.ErrForbidden
	}
	bad := &records.FieldError{Object: object, Field: field, Attribute: field, Path: "/" + field, Code: "invalid"}
	var labels []string
	switch v := raw.(type) {
	case nil:
		return values, nil, nil
	case string:
		labels = []string{v}
	case []any:
		if len(v) > records.MaxTags {
			return nil, nil, bad
		}
		labels = make([]string, len(v))
		for i, item := range v {
			label, ok := item.(string)
			if !ok {
				return nil, nil, bad
			}
			labels[i] = label
		}
	default:
		return nil, nil, bad
	}
	if len(labels) == 0 {
		return values, nil, nil
	}
	catalog, err := t.tagCatalog()
	if err != nil {
		return nil, nil, err
	}
	next, keys, err := catalog.ResolveLabels(labels, true)
	if err != nil {
		return nil, nil, bad
	}
	internal := make([]any, len(keys))
	for i, key := range keys {
		internal[i] = key
	}
	// A serialization retry must start with the original text.
	out := maps.Clone(values)
	out[field] = internal
	if next.Version == catalog.Version {
		return out, nil, nil
	}
	return out, &next, nil
}

// The catalog and the record share one serializable transaction. A failed
// graph (including row/attribute ACLs) rolls back new names too. Upsert
// defers this step until the actual write inside its savepoint.
func (t *recordTx) acceptTagNames(object string, values map[string]any) (map[string]any, error) {
	out, next, err := t.prepareTagNames(object, values, true)
	if err != nil || next == nil {
		return out, err
	}
	return out, t.saveTags(*t.tags, *next)
}

func (t *recordTx) acceptTagChange(object string, change records.Change) (records.Change, error) {
	if t.actor.KeyID == "" {
		return change, nil
	}
	var err error
	change.Values, err = t.acceptTagNames(object, change.Values)
	if err != nil {
		return records.Change{}, err
	}
	change.Related = slices.Clone(change.Related)
	for i, node := range change.Related {
		change.Related[i].Values, err = t.acceptTagNames(node.Object, node.Values)
		if err != nil {
			return records.Change{}, err
		}
	}
	return change, nil
}

// Translate at the response boundary, after authorization and all rule
// evaluation. A deleted tag has no display name and must not expose its key.
func (t *recordTx) exposeTagNames(object string, rows ...records.Row) error {
	if t.actor.KeyID == "" || len(rows) == 0 {
		return nil
	}
	field := t.cat.TagField(object)
	var names map[string]string
	load := func() error {
		if names != nil {
			return nil
		}
		catalog, err := t.tagCatalog()
		if err != nil {
			return err
		}
		names = make(map[string]string, len(catalog.Items))
		for _, item := range catalog.Items {
			names[item.Key] = item.Label
		}
		return nil
	}
	replace := func(values map[string]any, key string) error {
		keys, ok := values[key].([]any)
		if !ok || len(keys) == 0 {
			return nil
		}
		if err := load(); err != nil {
			return err
		}
		labels := make([]any, 0, len(keys))
		for _, raw := range keys {
			id, _ := raw.(string)
			if label, found := names[id]; found {
				labels = append(labels, label)
			}
		}
		values[key] = labels
		return nil
	}
	for _, row := range rows {
		if err := replace(row.Values, field); err != nil {
			return err
		}
		for path := range row.RelatedValues {
			// The system field is reserved on every record object.
			if strings.HasSuffix(path, ".tags") {
				if err := replace(row.RelatedValues, path); err != nil {
					return err
				}
			}
		}
		if state := row.RuleStates[field]; state.OptionKeys != nil {
			if err := load(); err != nil {
				return err
			}
			choices := make([]string, 0, len(*state.OptionKeys))
			for _, key := range *state.OptionKeys {
				if label, ok := names[key]; ok {
					choices = append(choices, label)
				}
			}
			state.OptionKeys = &choices
			row.RuleStates[field] = state
		}
	}
	return nil
}
