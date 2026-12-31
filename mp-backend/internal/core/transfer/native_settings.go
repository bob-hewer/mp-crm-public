package transfer

import (
	"context"
	"encoding/json"
	"maps"
	"reflect"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/messages"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/utils/jsonutil"
)

// Only shared presentation belongs to a selected object. Personal data
// travels with the owning accounts in an encrypted system package.
type ObjectSettings struct {
	Layouts   map[string]records.Layout    `json:"layouts,omitempty"`
	Views     map[string]records.SavedView `json:"views,omitempty"`
	Workflows map[string]PortableWorkflow  `json:"workflows,omitempty"`
}

type PortableWorkflow struct {
	Draft     workflows.Definition  `json:"draft"`
	Published *workflows.Definition `json:"published,omitempty"`
	Revision  int64                 `json:"-"`
	Active    int64                 `json:"-"`
}

type SettingsRepository interface {
	TransferSettings(context.Context, access.Principal, string, []string) (map[string]ObjectSettings, error)
}

func (policy ObjectSettings) Empty() bool {
	return len(policy.Layouts)+len(policy.Views)+len(policy.Workflows) == 0
}

func (w PortableWorkflow) Validate(object string) error {
	for _, def := range []*workflows.Definition{&w.Draft, w.Published} {
		if def == nil {
			continue
		}
		if def.Object != object || def.ValidateDraft() != nil {
			return records.ErrInvalid
		}
		// A credential or sealed destination is installation-bound. The
		// protected system mode is required for such graphs.
		if def.Trigger.WebhookKey != "" {
			return &records.FieldError{Object: object, Path: "/workflows", Code: "protected_workflow"}
		}
		for _, node := range def.ExecutionNodes() {
			if node.HTTP != nil || node.Destination != "" {
				return &records.FieldError{Object: object, Path: "/workflows", Code: "protected_workflow"}
			}
		}
	}
	return nil
}

func (in NativeImport) messages(c *metadata.Catalog, changes *ImportDefinitions, out *NativeReview) error {
	if in.IncludeMessages != nil && !*in.IncludeMessages {
		return nil
	}
	current := c.MessageOverrides()
	for _, locale := range slices.Sorted(maps.Keys(in.Package.Messages)) {
		if !metadata.MessageLocale(locale) {
			return records.ErrInvalid
		}
		next := map[string]string{}
		maps.Copy(next, current[locale])
		for _, key := range slices.Sorted(maps.Keys(in.Package.Messages[locale])) {
			value := in.Package.Messages[locale][key]
			prev, exists := current[locale][key]
			if exists && value == prev {
				continue
			}
			path := "/messages/" + locale + "/" + key
			if exists {
				out.Differences = append(out.Differences, Difference{Path: path, Label: locale + " · " + key, Kind: "setting"})
			}
			if !in.Choices.Keep(path) {
				next[key] = value
			}
		}
		if !messages.ValidOverrides(locale, current[locale], next) {
			return &records.FieldError{Path: "/messages/" + locale, Code: "invalid_package_value"}
		}
		if !maps.Equal(current[locale], next) {
			if changes.Messages == nil {
				changes.Messages = map[string]json.RawMessage{}
			}
			changes.Messages[locale] = entityJSON(map[string]any{"messages": next})
			out.Settings = append(out.Settings, "messages/"+locale)
		}
	}
	return nil
}

func sameSetting(a, b any) bool {
	left, err := jsonutil.ParseValue(entityJSON(a))
	if err != nil {
		return false
	}
	right, err := jsonutil.ParseValue(entityJSON(b))
	return err == nil && reflect.DeepEqual(left, right)
}

func (out *NativeReview) addObjectDifference(object string, diff Difference) {
	path := "/objects/" + object
	for i := range out.Differences {
		root := &out.Differences[i]
		if root.Path == path {
			root.Children = append(root.Children, diff)
			return
		}
	}
	out.Differences = append(out.Differences, Difference{Path: path, Label: object, Kind: "object", Children: []Difference{diff}})
}

func (in NativeImport) settings(ctx context.Context, p access.Principal, repo NativeRepository, candidate *metadata.Catalog, objects map[string]json.RawMessage, out *NativeReview) (map[string]ObjectSettings, error) {
	if len(in.Package.Settings) == 0 {
		return nil, nil
	}
	store, ok := repo.(SettingsRepository)
	if !ok {
		return nil, records.ErrUnavailable
	}
	current, err := store.TransferSettings(ctx, p, out.Revision, slices.Sorted(maps.Keys(objects)))
	if err != nil {
		return nil, err
	}
	planned := map[string]ObjectSettings{}
	for _, object := range slices.Sorted(maps.Keys(in.Package.Settings)) {
		if in.Package.Objects[object] == nil {
			return nil, records.ErrInvalid
		}
		if objects[object] == nil {
			continue
		}
		next, old := in.Package.Settings[object], current[object]
		plan := ObjectSettings{Layouts: map[string]records.Layout{}, Views: map[string]records.SavedView{}, Workflows: map[string]PortableWorkflow{}}
		replace := func(kind, key string, exists bool) bool {
			path := "/objects/" + object + "/" + kind + "/" + key
			if exists {
				out.addObjectDifference(object, Difference{Path: path, Kind: "setting", Label: kind + "/" + key})
			}
			if in.Choices.Keep(path) {
				return false
			}
			out.Settings = append(out.Settings, path)
			return true
		}
		for _, key := range slices.Sorted(maps.Keys(next.Layouts)) {
			item := next.Layouts[key]
			if !metadata.ValidResourceKey(key) {
				return nil, records.ErrInvalid
			}
			local, exists := old.Layouts[key]
			item.Version, item.Revision = local.Version, ""
			if exists && sameSetting(local, item) {
				continue
			}
			if replace("layouts", key, exists) {
				if !item.ValidContent() || !item.ValidFields(candidate, p, object) {
					return nil, &records.FieldError{Object: object, Path: "/layouts/" + key, Code: "invalid_package_value"}
				}
				plan.Layouts[key] = item
			}
		}
		for _, id := range slices.Sorted(maps.Keys(next.Views)) {
			item := next.Views[id]
			if !records.ValidID(id) || item.Scope != records.SharedView || item.Validate() != nil {
				return nil, records.ErrInvalid
			}
			local, exists := old.Views[id]
			item.ID, item.Version, item.Editable = id, local.Version, false
			if exists && sameSetting(local, item) {
				continue
			}
			if replace("views", id, exists) {
				plan.Views[id] = item
			}
		}
		for _, key := range slices.Sorted(maps.Keys(next.Workflows)) {
			item := next.Workflows[key]
			if !workflows.ValidName(key) {
				return nil, records.ErrInvalid
			}
			if err := item.Validate(object); err != nil {
				return nil, err
			}
			local, exists := old.Workflows[key]
			if exists && sameSetting(local, item) {
				continue
			}
			item.Revision, item.Active = local.Revision, local.Active
			if replace("workflows", key, exists) {
				plan.Workflows[key] = item
			}
		}
		if !plan.Empty() {
			planned[object] = plan
		}
	}
	return planned, nil
}
