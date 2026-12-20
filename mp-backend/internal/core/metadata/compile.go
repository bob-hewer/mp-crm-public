package metadata

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"mpcrm/internal/utils/jsonutil"
)

const maxIdentifierBytes = 128

var (
	fieldName     = regexp.MustCompile(`^[a-z][A-Za-z0-9]*$`)
	objectName    = regexp.MustCompile(`^[A-Z][A-Za-z0-9]*$`)
	fieldTypeName = regexp.MustCompile(`^[a-z][A-Za-z0-9]*(_[a-z][A-Za-z0-9]*)*$`)
	auditFields   = [...]string{"createdAt", "updatedAt", "createdBy", "updatedBy"}
)

func validIdentifier(name string, grammar *regexp.Regexp) bool {
	return len(name) <= maxIdentifierBytes && grammar.MatchString(name)
}

func isAuditField(name string) bool { return slices.Contains(auditFields[:], name) }

// Compile validates the entire namespace before exposing a catalog. Traversing
// maps in key order makes the first diagnostic reproducible across restarts.
func Compile(input Definitions) (*Catalog, error) {
	defs := cloneDefinitions(input)
	for _, name := range slices.Sorted(maps.Keys(defs.FieldTypes)) {
		if !validIdentifier(name, fieldTypeName) {
			return nil, fmt.Errorf("invalid field type key %q", name)
		}
		if err := validateFieldType(name, defs.FieldTypes[name]); err != nil {
			return nil, fmt.Errorf("field type %q: %w", name, err)
		}
	}
	if _, exists := defs.Objects["User"]; !exists {
		return nil, fmt.Errorf("missing User object for audit relations")
	}

	attributes := make(map[string][]Attribute, len(defs.Objects))
	indexes := make(map[string]ObjectIndexes, len(defs.Objects))
	uniqueFields := map[relationKey]bool{}
	for _, name := range slices.Sorted(maps.Keys(defs.Objects)) {
		if !validIdentifier(name, objectName) {
			return nil, fmt.Errorf("invalid object key %q", name)
		}
		object := defs.Objects[name]
		installTitle(&object, defs.FieldTypes)
		if err := installAudit(&object); err != nil {
			return nil, AtObjectSource(name, err)
		}
		if err := installTags(&object, defs.FieldTypes); err != nil {
			return nil, AtObjectSource(name, err)
		}
		attrs, err := compileObject(defs, object)
		if err != nil {
			return nil, AtObjectSource(name, err)
		}
		indexes[name], err = compileFieldIndexes(name, &object, defs.FieldTypes)
		if err != nil {
			return nil, AtObjectSource(name, err)
		}
		for _, index := range indexes[name].Fields {
			if index.Unique {
				uniqueFields[relationKey{name, index.Field}] = true
			}
		}
		defs.Objects[name] = object
		attributes[name] = attrs
	}
	if err := prepareProtection(&defs); err != nil {
		return nil, fmt.Errorf("metadata protection: %w", err)
	}
	catalog := &Catalog{definitions: defs, attributes: attributes, indexes: indexes, uniqueFields: uniqueFields}
	if err := catalog.indexRecordFields(); err != nil {
		return nil, err
	}
	bindings, err := compileRelationBindings(defs, catalog.IsUnique)
	if err != nil {
		return nil, err
	}
	catalog.bindings = bindings
	if err := catalog.validateArchives(); err != nil {
		return nil, err
	}
	for _, object := range slices.Sorted(maps.Keys(defs.Objects)) {
		relations := defs.Objects[object].Relations
		for _, field := range slices.Sorted(maps.Keys(relations)) {
			targets := relations[field].Targets
			for i, target := range targets {
				if !catalog.ObjectUse(target).Relatable {
					err := fmt.Errorf("relation %s.%s may not target object %q", object, field, target)
					return nil, AtObjectSource(object, invalidRelation(field, fmt.Sprintf("/targets/%d", i), "invalid_relation_target", err))
				}
			}
			// Canonicalize the allowlist only after all indexed diagnostics
			// have used the original order of the submitted targets.
			slices.Sort(targets)
			for i := 1; i < len(targets); i++ {
				if targets[i] == targets[i-1] {
					err := fmt.Errorf("duplicate relation target %q", targets[i])
					return nil, AtObjectSource(object, invalidRelation(field, "/targets", "duplicate_relation_target", err))
				}
			}
		}
	}
	if err := catalog.bindOptionCatalogs(); err != nil {
		return nil, err
	}
	if err := catalog.compileExpressions(); err != nil {
		return nil, err
	}
	catalog.indexActiveMembers()
	for _, name := range slices.Sorted(maps.Keys(defs.Objects)) {
		if err := catalog.validateObjectViews(name); err != nil {
			return nil, AtObjectSource(name, err)
		}
		if raw := defs.Objects[name].Settings["taskFieldScopes"]; raw != nil {
			if err := catalog.compileTaskFieldScopes(name, raw); err != nil {
				return nil, AtObjectSource(name, prefixSourcePath("/settings/taskFieldScopes", err))
			}
		}
	}
	if err := catalog.updateDigest(); err != nil {
		return nil, err
	}
	return catalog, nil
}

func (catalog *Catalog) updateDigest() error {
	raw, err := json.Marshal(catalog.definitions)
	if err != nil {
		return fmt.Errorf("encoding compiled definitions: %w", err)
	}
	sum := sha256.Sum256(raw)
	catalog.digest = hex.EncodeToString(sum[:])
	return nil
}

func validateFieldType(name string, ft FieldType) error {
	if err := validateSettingDeclarations(ft.Settings); err != nil {
		return err
	}
	if ft.Component != "" && !validIdentifier(ft.Component, fieldTypeName) {
		return fmt.Errorf("invalid component key %q", ft.Component)
	}
	if ft.Collection && ft.Relation != "" {
		return fmt.Errorf("relation cardinality already defines whether values form a collection")
	}

	switch ft.Relation {
	case "", "one", "many", "parent", "parents":
	default:
		return fmt.Errorf("unknown relation cardinality %q", ft.Relation)
	}
	if len(ft.Attributes) == 0 {
		return fmt.Errorf("requires at least one attribute template")
	}
	roles := make(map[string]AttributeTemplate, len(ft.Attributes))
	suffixes := make(map[string]bool, len(ft.Attributes))
	for _, a := range ft.Attributes {
		if !validIdentifier(a.Role, fieldName) {
			return fmt.Errorf("invalid role %q", a.Role)
		}
		if a.Suffix != "" && !validIdentifier(a.Suffix, objectName) {
			return fmt.Errorf("invalid suffix %q", a.Suffix)
		}
		if _, ok := roles[a.Role]; ok {
			return fmt.Errorf("duplicate attribute role %q", a.Role)
		}
		if suffixes[a.Suffix] {
			return fmt.Errorf("duplicate attribute suffix %q", a.Suffix)
		}
		roles[a.Role] = a
		suffixes[a.Suffix] = true
		switch a.Kind {
		case "text", "uuid", "decimal", "integer", "boolean", "date", "datetime", "json":
		case "result":
			if a.Storage != "derived" {
				return fmt.Errorf("unresolved result for role %q must be derived", a.Role)
			}
		default:
			return fmt.Errorf("role %q has unknown kind %q", a.Role, a.Kind)
		}
		switch a.Storage {
		case "column", "derived":
		case "reference":
			if ft.Relation == "" || (a.Role != "id" && !discriminator(ft.Relation, a)) {
				return fmt.Errorf("unsupported reference role %q for relation %q", a.Role, ft.Relation)
			}
		default:
			return fmt.Errorf("role %q has unknown storage %q", a.Role, a.Storage)
		}
		if ft.Relation == "parents" && a.Role == "parentType" {
			return fmt.Errorf("role parentType conflicts with the projected type discriminator")
		}
		if IsDiscriminatorKey(a.Suffix) && !discriminator(ft.Relation, a) {
			return fmt.Errorf("reserved discriminator suffix %q", a.Suffix)
		}
	}
	if expected, fixed := standardCardinality(name); fixed {
		if ft.Relation != expected || len(ft.Attributes) != len(relationTemplates(expected)) {
			return fmt.Errorf("requires the standard %q relation template", expected)
		}
	}
	if ft.Relation != "" {
		for _, expected := range relationTemplates(ft.Relation) {
			if roles[expected.Role] != expected {
				return fmt.Errorf("relation %q requires %s role with suffix %q, kind %q and storage %q", ft.Relation, expected.Role, expected.Suffix, expected.Kind, expected.Storage)
			}
		}
	}
	switch name {
	case "createdAt", "updatedAt":
		if ft.Collection || ft.Relation != "" || len(roles) != 1 || roles["value"] != (AttributeTemplate{Role: "value", Kind: "datetime", Storage: "column"}) {
			return fmt.Errorf("audit timestamp must provide a datetime column")
		}
	}
	return nil
}

func standardCardinality(name string) (string, bool) {
	switch name {
	case "relation", "createdBy", "updatedBy":
		return "one", true
	case "relation_many":
		return "many", true
	case "parent":
		return "parent", true
	case "parent_many":
		return "parents", true
	default:
		return "", false
	}
}

func relationTemplates(cardinality string) []AttributeTemplate {
	id := AttributeTemplate{Role: "id", Suffix: "Id", Kind: "uuid", Storage: "reference"}
	name := AttributeTemplate{Role: "name", Suffix: "Name", Kind: "text", Storage: "derived"}
	target := AttributeTemplate{Role: "type", Suffix: "ParentType", Kind: "text", Storage: "reference"}
	if cardinality == "many" || cardinality == "parents" {
		id.Suffix, id.Kind = "Ids", "json"
		name.Suffix, name.Kind = "Names", "json"
		target.Suffix, target.Kind = "ParentTypes", "json"
	}
	if cardinality == "parent" || cardinality == "parents" {
		return []AttributeTemplate{id, name, target}
	}
	return []AttributeTemplate{id, name}
}

// IsDiscriminatorKey identifies the reserved query names for polymorphic types.
func IsDiscriminatorKey(key string) bool {
	return key == "parentType" || key == "parentTypes" || strings.HasSuffix(key, "ParentType") || strings.HasSuffix(key, "ParentTypes")
}

func discriminator(cardinality string, a AttributeTemplate) bool {
	return a.Role == "type" && (cardinality == "parent" && a.Suffix == "ParentType" || cardinality == "parents" && a.Suffix == "ParentTypes")
}

func installAudit(o *Object) error {
	if o.Fields == nil {
		o.Fields = make(map[string]Field)
	}
	if o.Relations == nil {
		o.Relations = make(map[string]Relation)
	}
	for _, key := range auditFields {
		if field, ok := o.Fields[key]; ok {
			if len(field.Settings) != 0 {
				return fmt.Errorf("audit field %q cannot override settings", key)
			}
			if field.Type != key {
				return fmt.Errorf("audit field %q requires field type %q", key, key)
			}
		} else {
			o.Fields[key] = Field{Type: key}
		}
		if key != "createdBy" && key != "updatedBy" {
			continue
		}
		if r, ok := o.Relations[key]; ok {
			if len(r.Targets) != 1 || r.Targets[0] != "User" {
				return invalidRelation(key, "/targets", "invalid_relation_target", fmt.Errorf("audit relation %q must target User", key))
			}
		} else {
			o.Relations[key] = Relation{Targets: []string{"User"}}
		}
	}
	return nil
}

func compileObject(d Definitions, o Object) ([]Attribute, error) {
	if err := normalizeSettings(o.Settings, func(key string, value any) error {
		if key == "uniqueSets" || key == "duplicateFields" {
			return AtSourcePath("/settings/"+key, InvalidSetting("unknown_member", nil, fmt.Errorf("use object indexes")))
		}
		if _, known := baseObjectSettings[key]; known {
			if err := validateObjectSetting(key, value); err != nil {
				return prefixSourcePath("/settings/"+escapePointer(key), err)
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	byKey := map[string]Attribute{}
	for _, key := range slices.Sorted(maps.Keys(o.Fields)) {
		field := o.Fields[key]
		if !validIdentifier(key, fieldName) {
			return nil, fmt.Errorf("invalid field key %q", key)
		}
		if IsDiscriminatorKey(key) {
			return nil, fmt.Errorf("field %q has a reserved discriminator suffix", key)
		}
		if isAuditField(field.Type) && field.Type != key {
			return nil, fmt.Errorf("field %q cannot use server-owned audit type %q", key, field.Type)
		}
		ft, ok := d.FieldTypes[field.Type]
		if !ok {
			return nil, fmt.Errorf("field %q references unknown field type %q", key, field.Type)
		}
		settingsPath := "/fields/" + escapePointer(key) + "/settings"
		if err := normalizeSettings(field.Settings, func(setting string, value any) error {
			if err := validateSetting(ft.Settings, setting, value); err != nil {
				return prefixSourcePath(settingsPath+"/"+escapePointer(setting), err)
			}
			return nil
		}); err != nil {
			return nil, err
		}
		if err := validateValueLimits(field, ft); err != nil {
			return nil, prefixSourcePath(settingsPath, err)
		}
		if err := validateRelation(d.Objects, o.Relations, key, ft.Relation); err != nil {
			return nil, fmt.Errorf("field %q: %w", key, err)
		}
		if disabled := field.Settings["disabledCreateTargets"]; disabled != nil && (ft.Relation == "parent" || ft.Relation == "parents") {
			var targets []string
			if err := json.Unmarshal(disabled, &targets); err != nil {
				return nil, err
			}
			for _, target := range targets {
				if !slices.Contains(o.Relations[key].Targets, target) {
					return nil, AtSourcePath(settingsPath+"/disabledCreateTargets", InvalidSetting("invalid_choice", nil, fmt.Errorf("creation restriction outside relation targets")))
				}
			}
		}
		for _, template := range ft.Attributes {
			attr := Attribute{Key: key + template.Suffix, Field: key, Role: template.Role, Kind: template.Kind, Storage: template.Storage}
			if len(attr.Key) > maxIdentifierBytes {
				return nil, fmt.Errorf("generated attribute %q exceeds %d bytes", attr.Key, maxIdentifierBytes)
			}
			if IsDiscriminatorKey(attr.Key) && !discriminator(ft.Relation, template) {
				return nil, fmt.Errorf("generated attribute %q is reserved for polymorphic references", attr.Key)
			}
			if _, ok := o.Fields[attr.Key]; ok && attr.Key != key {
				return nil, fmt.Errorf("attribute %q from field %q collides with another field", attr.Key, key)
			}
			if other, ok := byKey[attr.Key]; ok {
				return nil, fmt.Errorf("fields %q and %q generate the same attribute %q", key, other.Field, attr.Key)
			}
			byKey[attr.Key] = attr
		}
	}
	for _, key := range slices.Sorted(maps.Keys(o.Relations)) {
		if _, ok := o.Fields[key]; !ok {
			return nil, invalidRelation(key, "", "missing_relation_field", fmt.Errorf("relation %q has no corresponding field", key))
		}
	}
	if err := validateSchedule(o); err != nil {
		return nil, err
	}
	if err := validateObjectTitle(o, d.FieldTypes); err != nil {
		return nil, err
	}
	attributes := slices.Collect(maps.Values(byKey))
	slices.SortFunc(attributes, func(a, b Attribute) int { return cmp.Compare(a.Key, b.Key) })
	return attributes, nil
}

// A relation can fail because another endpoint changed. Locate the
// declaration for the author without guessing which file to repair.
func invalidRelation(field, suffix, code string, err error) error {
	return AtSourcePath(wireRule(field, "/relation"+suffix), InvalidSetting(code, nil, fmt.Errorf("%w: %w", ambiguousSource, err)))
}

func validateRelation(objects map[string]Object, relations map[string]Relation, field, cardinality string) error {
	r, ok := relations[field]
	if cardinality == "" {
		if ok {
			return invalidRelation(field, "", "unexpected_relation", fmt.Errorf("scalar field cannot declare a relation"))
		}
		return nil
	}
	if !ok || len(r.Targets) == 0 {
		return invalidRelation(field, "/targets", "invalid_target_count", fmt.Errorf("relation requires at least one target"))
	}
	if (cardinality == "one" || cardinality == "many") && len(r.Targets) != 1 {
		return invalidRelation(field, "/targets", "invalid_target_count", fmt.Errorf("fixed relation requires exactly one target object type"))
	}
	for i, target := range r.Targets {
		if _, ok := objects[target]; !ok {
			return invalidRelation(field, fmt.Sprintf("/targets/%d", i), "unknown_relation_target", fmt.Errorf("unknown relation target %q", target))
		}
	}
	return nil
}

func normalizeSettings(settings map[string]json.RawMessage, check func(string, any) error) error {
	for _, name := range slices.Sorted(maps.Keys(settings)) {
		// Nested object member order and whitespace must not change a revision.
		value, err := jsonutil.ParseValue(settings[name])
		if err != nil {
			return fmt.Errorf("decoding setting %q: %w", name, err)
		}
		if check != nil {
			if err := check(name, value); err != nil {
				return fmt.Errorf("setting %q: %w", name, err)
			}
		}
		canonical, err := json.Marshal(value)
		if err != nil {
			return fmt.Errorf("encoding setting %q: %w", name, err)
		}
		settings[name] = canonical
	}
	return nil
}
