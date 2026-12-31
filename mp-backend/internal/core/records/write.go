package records

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

type Ref struct{ Object, ID string }
type Input struct {
	Values    map[string]FieldValue
	Columns   map[string]any
	Relations map[string][]Ref
}

func flag(f metadata.Field, key string) bool { return string(f.Settings[key]) == "true" }
func UnconditionallyRequired(f metadata.Field) bool {
	return f.UnconditionallyRequired()
}
func apiAllows(f metadata.Field, key string) bool {
	var api map[string]bool
	_ = json.Unmarshal(f.Settings["api"], &api)
	b, set := api[key]
	return !set || b
}

// hasValueCodec reports whether the repository can read and write every stored
// role of this shape. It must not drop an auxiliary value on a nested draft.
func hasValueCodec(t metadata.FieldType) bool {
	for _, a := range t.Attributes {
		if t.Relation == "" {
			if a.Storage != "column" {
				return false
			}
			continue
		}
		switch a.Role {
		case "id", "type":
			if a.Storage != "reference" {
				return false
			}
		case "name":
			if a.Storage != "derived" {
				return false
			}
		default:
			return false
		}
	}
	return true
}
func readable(c *metadata.Catalog, p access.Principal, object, key string, f metadata.Field, t metadata.FieldType) bool {
	if !c.FieldUse(object, key).Visible || p.KeyID != "" && !apiAllows(f, "read") {
		return false
	}
	if len(t.Attributes) == 1 && t.Attributes[0].Kind == "result" {
		_, ok := c.Computation(object, key)
		return ok && c.AttributeUse(object, key).Visible
	}
	if !hasValueCodec(t) {
		return false
	}
	for _, a := range t.Attributes {
		if a.Kind != "result" && c.AttributeUse(object, key+a.Suffix).Visible {
			return true
		}
	}
	return false
}
func ReadableField(c *metadata.Catalog, p access.Principal, object, key string) bool {
	f, t, ok := c.RecordField(object, key)
	return ok && readable(c, p, object, key, f, t)
}
func WritableField(c *metadata.Catalog, p access.Principal, object, key string, create bool) bool {
	f, t, ok := c.RecordField(object, key)
	if !ok {
		return false
	}
	return writable(c, p, object, key, f, t, create)
}
func writable(c *metadata.Catalog, p access.Principal, object, key string, f metadata.Field, t metadata.FieldType, create bool) bool {
	return compileWritePolicy(c, object, key, f, t).allows(p.KeyID != "", create)
}

type writePolicy struct {
	enabled, apiWrite          bool
	apiOnly, immutableOnUpdate bool
}

func (policy writePolicy) allows(api, create bool) bool {
	if !policy.enabled || api && !policy.apiWrite {
		return false
	}
	return (api || !policy.apiOnly) && (create || !policy.immutableOnUpdate)
}

func compileWritePolicy(c *metadata.Catalog, object, key string, f metadata.Field, t metadata.FieldType) writePolicy {
	if !hasValueCodec(t) || c.HasComputation(object, key) || !c.FieldUse(object, key).Visible || flag(f, "systemManaged") || !f.BaseEditable() && f.EditCondition() == nil {
		return writePolicy{}
	}
	switch f.Type {
	case "createdAt", "createdBy", "updatedAt", "updatedBy", "uuid", "auto_number", "lookup", "expression", "rollup":
		return writePolicy{}
	}
	for _, a := range t.Attributes {
		if a.Storage != "derived" && !c.AttributeUse(object, key+a.Suffix).Visible {
			return writePolicy{}
		}
	}
	return writePolicy{
		enabled:           true,
		apiWrite:          apiAllows(f, "read") && apiAllows(f, "write"),
		apiOnly:           string(f.Settings["editability"]) == `"api_only"`,
		immutableOnUpdate: f.ImmutableOnUpdate(),
	}
}

// FieldGrantActions describes applicable selectors before any role is
// assigned. A field with closed manager settings can still hold record data.
// Use the published write contract without exposing those settings.
func FieldGrantActions(c *metadata.Catalog, acl metadata.ObjectACL, object, key string) []string {
	f, typ, ok := c.RecordField(object, key)
	if !ok || !readable(c, access.Principal{}, object, key, f, typ) {
		return nil
	}
	actions := []string{"read", "read_feed"}
	policy := compileWritePolicy(c, object, key, f, typ)
	canWrite := func(create bool) bool { return policy.allows(false, create) || policy.allows(true, create) }
	if !canWrite(true) {
		return actions
	}
	actions = append(actions, "create")
	if canWrite(false) {
		actions = append(actions, "update")
	}
	if typ.Relation != "" {
		if key == acl.AssigneeField() || key == acl.GroupField {
			return append(actions, "assign")
		}
		return append(actions, "relate")
	}
	return actions
}

// DecodeValues translates a command without a record identity (e.g. validation
// of a field editor). DecodeValuesFor includes the record identity in diagnostics.
func DecodeValues(c *metadata.Catalog, p access.Principal, object string, values map[string]any, create bool) (Input, error) {
	return DecodeValuesFor(c, p, Ref{Object: object}, values, create)
}

func DecodeValuesFor(c *metadata.Catalog, p access.Principal, ref Ref, values map[string]any, create bool) (Input, error) {
	in, err := (&CommandDecoder{catalog: c}).decodeCommand(p, ref, values, create, create)
	if err != nil {
		return Input{}, err
	}
	return in, nil
}

// DecodeDraftValues validates the explicitly edited fields of an incomplete
// record. Only preview may use a partial result alongside field diagnostics.
func DecodeDraftValues(c *metadata.Catalog, p access.Principal, ref Ref, values map[string]any, create bool) (Input, error) {
	return (&CommandDecoder{catalog: c}).decodeCommand(p, ref, values, create, false)
}

// CommandDecoder holds only immutable field declarations from one catalog
// publication. Row authorization remains the responsibility of the caller.
type CommandDecoder struct {
	catalog *metadata.Catalog
	fields  map[string]map[string]commandField
}

type commandField struct {
	field       metadata.Field
	typ         metadata.FieldType
	targets     []string
	constraints valueConstraints
	codec       bool
	policy      writePolicy
}

func compileCommandField(c *metadata.Catalog, object, key string) commandField {
	f, t, _ := c.RecordField(object, key)
	return commandField{
		field: f, typ: t, targets: c.RelationTargets(object, key),
		constraints: constraintsFor(f), codec: hasValueCodec(t), policy: compileWritePolicy(c, object, key, f, t),
	}
}

func NewCommandDecoder(c *metadata.Catalog) *CommandDecoder {
	d := &CommandDecoder{catalog: c, fields: make(map[string]map[string]commandField)}
	for object := range c.RecordObjects() {
		keys, _ := c.RecordFields(object)
		fields := make(map[string]commandField, len(keys))
		for _, key := range keys {
			fields[key] = compileCommandField(c, object, key)
		}
		d.fields[object] = fields
	}
	return d
}

func (d *CommandDecoder) DecodeDraftValues(p access.Principal, ref Ref, values map[string]any, create bool) (Input, error) {
	return d.decodeCommand(p, ref, values, create, false)
}

func (d *CommandDecoder) decodeCommand(p access.Principal, ref Ref, values map[string]any, create, checkMissing bool) (Input, error) {
	return d.decodeFields(p, ref, values, decodeOptions{create: create, checkMissing: checkMissing})
}

// DecodeMatchValues shares contact normalization and typed input with writes.
// Readable, immutable fields can also identify a record. The caller must enforce
// filter and row access before returning any matches.
func (d *CommandDecoder) DecodeMatchValues(p access.Principal, object string, values map[string]any) (Input, error) {
	return d.decodeFields(p, Ref{Object: object}, values, decodeOptions{matching: true})
}

type decodeOptions struct {
	create, checkMissing, matching, restore bool
}

// DecodeRestoreValues is only for a complete installation transfer. It is
// independent of manual editability, defaults and write-time automation.
func (d *CommandDecoder) DecodeRestoreValues(ref Ref, values map[string]any) (Input, error) {
	return d.decodeFields(access.Principal{}, ref, values, decodeOptions{create: true, restore: true})
}

func (d *CommandDecoder) decodeFields(p access.Principal, ref Ref, values map[string]any, options decodeOptions) (Input, error) {
	c := d.catalog
	if !c.HasRecordObject(ref.Object) {
		return Input{}, ErrNotFound
	}
	out := Input{Values: map[string]FieldValue{}, Columns: map[string]any{}, Relations: map[string][]Ref{}}
	fields := make(map[string]bool, len(values))
	var unknown []string
	for attr := range values {
		if key, ok := c.RecordInputField(ref.Object, attr); ok {
			fields[key] = true
		} else {
			unknown = append(unknown, attr)
		}
	}
	if options.checkMissing {
		for key := range c.RequiredCreateFields(ref.Object) {
			if !fields[key] {
				fields[key] = false
			}
		}
	}
	var issues []error
	for _, key := range slices.Sorted(maps.Keys(fields)) {
		var plan commandField
		if d.fields == nil {
			plan = compileCommandField(c, ref.Object, key)
		} else {
			plan = d.fields[ref.Object][key]
		}
		f, t := plan.field, plan.typ
		can := plan.policy.allows(p.KeyID != "", options.create)
		if options.restore {
			// A historic value may be read-only today. The installation restore
			// path still validates the published type and never admits credentials,
			// derived attributes or audit columns through the value codec.
			can = !f.IsCredential() && f.Type != "createdAt" && f.Type != "updatedAt" && f.Type != "createdBy" && f.Type != "updatedBy"
			// A restored task can carry a retired priority. New writes still
			// require active options and unknown historical keys stay invalid.
			plan.constraints.restoreInactive = ref.Object == "Task" && key == "priority"
		}
		if options.matching {
			if !readable(c, p, ref.Object, key, f, t) {
				continue
			}
			can = true
			plan.constraints.required = false
		}
		if !fields[key] {
			if !can {
				issues = append(issues, ErrInvalid)
			} else {
				issues = append(issues, issue(key, "required"))
			}
			continue
		}
		if !plan.codec {
			issues = append(issues, issue(key, "unsupported_shape"))
			continue
		}
		if !can {
			return Input{}, ErrForbidden
		}
		value, e := decodeField(key, f, t, plan.targets, values, plan.constraints)
		if e != nil {
			issues = append(issues, e)
			continue
		}
		// ACL files identify roles by this immutable metadata identifier.
		if ref.Object == "Role" && key == "key" {
			if s, ok := values[key].(string); !ok || !metadata.ValidRoleKey(s) {
				issues = append(issues, issue(key, "invalid_role_key"))
				continue
			}
		}
		out.Values[key] = value
		value.materialize(key, t, &out)
	}
	slices.Sort(unknown)
	for _, key := range unknown {
		issues = append(issues, issue(key, "unknown_attribute"))
	}
	if len(issues) != 0 {
		return out, WithRecord(errors.Join(issues...), ref)
	}
	return out, nil
}
func inputKeys(key string, t metadata.FieldType) []string {
	return slices.Collect(t.RecordInputKeys(key))
}
