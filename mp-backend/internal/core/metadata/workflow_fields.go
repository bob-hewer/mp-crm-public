package metadata

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

var workflowTypes = []string{"short_text", "long_text", "integer", "decimal", "boolean", "date", "datetime", "duration"}

func WorkflowFieldTypes() []string { return slices.Clone(workflowTypes) }

type WorkflowFieldRequest struct {
	Object          string `json:"object"`
	Revision        string `json:"revision"`
	Label           string `json:"label,omitempty"`
	Key             string `json:"key"`
	Type            string `json:"type"`
	PublishExternal bool   `json:"publishExternal"`
}

func (c *Catalog) CanAddWorkflowField(object string) bool {
	return c.ObjectUse(object).Visible && c.ObjectAccess(object).Open && c.definitions.Protection["objects/"+object].AddFields
}

func (c *Catalog) NewWorkflowField(input WorkflowFieldRequest) (Field, error) {
	if !c.CanAddWorkflowField(input.Object) {
		return Field{}, ErrChangeForbidden
	}
	if !validIdentifier(input.Key, fieldName) || len(input.Key) > 63 || input.Key == "description" || reservedOwnershipKey(input.Key) || !slices.Contains(workflowTypes, input.Type) {
		return Field{}, ErrInvalidChange
	}
	if _, exists := c.definitions.Objects[input.Object].Fields[input.Key]; exists {
		return Field{}, ErrRevisionConflict
	}
	raw, err := json.Marshal(map[string]bool{"publishExternal": input.PublishExternal})
	field := Field{Type: input.Type, Settings: map[string]json.RawMessage{"hidden": json.RawMessage("true"), "workflowService": raw}}
	if input.Label != "" {
		if strings.TrimSpace(input.Label) == "" || utf8.RuneCountInString(input.Label) > 120 || strings.IndexFunc(input.Label, unicode.IsControl) >= 0 {
			return Field{}, ErrInvalidChange
		}
		field.Settings["label"], _ = json.Marshal(strings.TrimSpace(input.Label))
	}
	return field, err
}

// Service columns live on the record. Only a step's record adapter can lift
// their hidden flag. Every type, attribute and ACL decision still applies.
func (c *Catalog) ForWorkflowSteps() *Catalog {
	if c.workflowSteps || len(c.serviceFields) == 0 {
		return c
	}
	view := *c
	view.workflowSteps = true
	return &view
}

func (c *Catalog) ServiceFields(object string, external bool) []string {
	fields := []string{}
	for key, published := range c.serviceFields[object] {
		if !external || published {
			fields = append(fields, key)
		}
	}
	slices.Sort(fields)
	return fields
}

// An ordinary manager document cannot define a service field or lose one
// when replacing the rest of the object. Preserve the accepted definition.
func (c *Catalog) PreserveWorkflowFields(objects map[string]json.RawMessage) (map[string]json.RawMessage, error) {
	objects = maps.Clone(objects)
	for object, raw := range objects {
		doc, err := parseSourceDocument(raw)
		if err != nil {
			return nil, err
		}
		fields, _ := doc["fields"].(document)
		for key, entry := range fields {
			body, _ := entry.(document)
			settings, _ := body["settings"].(document)
			if _, exists := c.serviceFields[object][key]; exists || settings["workflowService"] != nil {
				return nil, ErrChangeForbidden
			}
		}
		if len(c.serviceFields[object]) == 0 {
			continue
		}
		if fields == nil {
			if _, present := doc["fields"]; present {
				return nil, ErrInvalidChange
			}
			fields = document{}
			doc["fields"] = fields
		}
		for key := range c.serviceFields[object] {
			fields[key] = c.definitions.Objects[object].Fields[key]
		}
		objects[object], err = json.Marshal(doc)
		if err != nil {
			return nil, err
		}
	}
	return objects, nil
}
