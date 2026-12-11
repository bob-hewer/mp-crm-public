package metadata

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"path"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/jsonutil"
)

// Load compiles a fresh catalogue from packaged factory files and optional instance overrides.
// Callers choose the two filesystem roots independently; only factory files can grant changes.
func Load(factory, custom fs.FS) (*Catalog, error) {
	return LoadObjects(factory, custom, nil)
}

// LoadObjects compiles proposed instance object documents without modifying their files.
func LoadObjects(factory, custom fs.FS, objects map[string]json.RawMessage) (*Catalog, error) {
	return LoadChanges(factory, custom, objects, nil)
}

// LoadChanges overlays proposed file deltas on disk without writing them. A
// present nil entry removes that override and exposes its factory baseline.
func LoadChanges(factory, custom fs.FS, objects, policies map[string]json.RawMessage) (*Catalog, error) {
	definitions, err := readChanges(factory, custom, objects, policies)
	if err != nil {
		return nil, err
	}
	return definitions.compileCatalog()
}

func (definitions sourceDefinitions) compileCatalog() (*Catalog, error) {
	catalog, err := Compile(definitions.Definitions)
	if err != nil {
		return nil, err
	}
	if err := catalog.checkRelationAuthoring(definitions.factoryBindings); err != nil {
		return nil, err
	}
	policies, err := catalog.combineACL(definitions.defaultACL, definitions.factoryACL, definitions.instanceACL)
	if err != nil {
		return nil, err
	}
	if err := catalog.installACL(policies); err != nil {
		return nil, err
	}
	return catalog, nil
}

type document = map[string]any

type sourceLayer struct {
	defaults    document
	definitions map[string]document
	protection  map[string]document
	policies    map[string]document
}

func readDefinitions(factory, custom fs.FS) (sourceDefinitions, error) {
	return readObjectDefinitions(factory, custom, nil)
}

func readObjectDefinitions(factory, custom fs.FS, objects map[string]json.RawMessage) (sourceDefinitions, error) {
	return readChanges(factory, custom, objects, nil)
}

func readChanges(factory, custom fs.FS, objects, policies map[string]json.RawMessage) (sourceDefinitions, error) {
	if factory == nil {
		return sourceDefinitions{}, errors.New("missing factory metadata filesystem")
	}
	base, err := readLayer(factory, true)
	if err != nil {
		return sourceDefinitions{}, fmt.Errorf("factory metadata: %w", err)
	}
	// The generated factory field must participate in the ordinary field protection
	// checks. Otherwise an object that permits new fields could treat a replacement
	// of its protected name as a newly created field.
	if _, ok := base.definitions["field-types/short_text.json"]; ok {
		for file, source := range base.definitions {
			if !strings.HasPrefix(file, "objects/") {
				continue
			}
			raw, provided := source["fields"]
			fields, ok := raw.(document)
			if !provided {
				fields = document{}
				source["fields"] = fields
			} else if !ok {
				continue
			} // strict decoding reports malformed input below
			if _, exists := fields["name"]; !exists {
				fields["name"] = document{"type": "short_text"}
			}
		}
	}
	instance, err := readLayer(custom, false)
	if err != nil {
		return sourceDefinitions{}, fmt.Errorf("custom metadata: %w", err)
	}

	for _, key := range slices.Sorted(maps.Keys(objects)) {
		if !ValidObjectKey(key) {
			return sourceDefinitions{}, fmt.Errorf("%w: invalid object key", ErrInvalidChange)
		}
		if objects[key] == nil {
			delete(instance.definitions, "objects/"+key+".json")
			continue
		}
		doc, err := jsonutil.ParseObject(objects[key])
		if err != nil {
			return sourceDefinitions{}, fmt.Errorf("%w: %s: %v", ErrInvalidChange, key, err)
		}
		instance.definitions["objects/"+key+".json"] = doc
	}

	for _, key := range slices.Sorted(maps.Keys(policies)) {
		if !ValidObjectKey(key) {
			return sourceDefinitions{}, fmt.Errorf("%w: invalid ACL object", ErrInvalidChange)
		}
		if policies[key] == nil {
			delete(instance.policies, key)
			continue
		}
		doc, err := jsonutil.ParseObject(policies[key])
		if err != nil {
			return sourceDefinitions{}, fmt.Errorf("%w: invalid ACL override: %w", ErrInvalidChange, err)
		}
		instance.policies[key] = doc
	}
	result := Definitions{FieldTypes: map[string]FieldType{}, Objects: map[string]Object{}, Protection: map[string]ManagerProtection{}}
	for _, file := range slices.Sorted(maps.Keys(base.definitions)) {
		if err := decodeDefinition(file, base.definitions[file], &result); err != nil {
			return sourceDefinitions{}, fmt.Errorf("factory definition/%s: %w", file, err)
		}
	}
	for _, file := range slices.Sorted(maps.Keys(base.protection)) {
		p, err := readPolicy(file, base.definitions[file], base.protection[file])
		if err != nil {
			return sourceDefinitions{}, fmt.Errorf("protection/%s: %w", file, err)
		}
		result.Protection[strings.TrimSuffix(file, ".json")] = p
	}
	if err := prepareProtection(&result); err != nil {
		return sourceDefinitions{}, fmt.Errorf("factory protection: %w", err)
	}
	factoryBindings := factoryRelationBindings(result)
	overrides := map[string]document{}
	added := map[string]map[string]bool{}
	for _, file := range slices.Sorted(maps.Keys(instance.definitions)) {
		patch := instance.definitions[file]
		key := strings.TrimSuffix(file, ".json")
		if strings.HasPrefix(file, "field-types/") {
			if base.definitions[file] != nil || isAuditField(definitionName(file)) {
				location := "/"
				if keys := slices.Sorted(maps.Keys(patch)); len(keys) > 0 {
					location += escapePointer(keys[0])
				}
				return sourceDefinitions{}, fmt.Errorf("custom definition/%s %s: factory field type definitions are immutable", file, location)
			}
			result.Protection[key] = defaultCustomType()
		} else {
			name := definitionName(file)
			added[file] = map[string]bool{}
			filtered, delta, err := filterObjectDocument(base.definitions[file], patch, result, name, added[file])
			if err != nil {
				return sourceDefinitions{}, fmt.Errorf("custom definition/%s: %w", file, err)
			}
			overrides[name] = delta
			patch = filtered
		}
		if err := decodeDefinition(file, patch, &result); err != nil {
			return sourceDefinitions{}, fmt.Errorf("custom definition/%s: %w", file, err)
		}
	}
	// Ownership of added fields is resolved after all type declarations have
	// been read. Instance files can never author their own protection policy.
	for _, file := range slices.Sorted(maps.Keys(instance.definitions)) {
		if !strings.HasPrefix(file, "objects/") {
			continue
		}
		name := definitionName(file)
		key := "objects/" + name
		o := result.Objects[name]
		p := result.Protection[key]
		if base.definitions[file] == nil {
			p = defaultCustomObject(o, result)
		} else {
			if len(added[file]) > 0 && p.Fields == nil {
				p.Fields = map[string]ManagerProtection{}
			}
			for field := range added[file] {
				p.Fields[field] = defaultCustomField(result.FieldTypes[o.Fields[field].Type])
			}
		}
		result.Protection[key] = p
	}
	return sourceDefinitions{Definitions: result, factoryBindings: factoryBindings, defaultACL: base.defaults, factoryACL: base.policies, instanceACL: instance.policies, overrides: overrides}, nil
}

func readLayer(root fs.FS, factory bool) (sourceLayer, error) {
	layer := sourceLayer{definitions: map[string]document{}, protection: map[string]document{}, policies: map[string]document{}}
	if root == nil {
		return layer, nil
	}
	err := fs.WalkDir(root, ".", func(file string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			return fmt.Errorf("%s: symlink is not a metadata entry", file)
		}
		if entry.IsDir() {
			switch file {
			case ".", "acl", "definition", "definition/field-types", "definition/objects":
				return nil
			case "protection", "protection/field-types", "protection/objects":
				if factory {
					return nil
				}
			}
			return fmt.Errorf("%s: unknown metadata directory", file)
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("%s: expected regular metadata file", file)
		}
		if file == ".gitkeep" && !factory {
			info, err := entry.Info()
			if err != nil {
				return err
			}
			if info.Size() == 0 {
				return nil
			}
			return errors.New(".gitkeep must be empty")
		}
		if file == defaultACLPath && factory {
			layer.defaults, err = readDocument(root, file)
			return err
		}
		if key, ok := strings.CutPrefix(file, "acl/"); ok {
			key, ok = strings.CutSuffix(key, ".json")
			if !ok || !ValidObjectKey(key) {
				return fmt.Errorf("%s: expected an object ACL", file)
			}
			doc, err := readDocument(root, file)
			if err != nil {
				return err
			}
			layer.policies[key] = doc
			return nil
		}
		definition, policy := strings.CutPrefix(file, "protection/")
		if !policy {
			var ok bool
			if definition, ok = strings.CutPrefix(file, "definition/"); !ok {
				return fmt.Errorf("%s: expected a file under definition or protection", file)
			}
		}
		dir, name := path.Split(definition)
		if (dir != "field-types/" && dir != "objects/") || !strings.HasSuffix(name, ".json") || name == ".json" {
			return fmt.Errorf("%s: expected a named JSON definition", file)
		}
		data, err := fs.ReadFile(root, file)
		if err != nil {
			return err
		}
		obj, err := jsonutil.ParseObject(data)
		if err != nil {
			return fmt.Errorf("%s: %w", file, err)
		}
		if policy {
			layer.protection[definition] = obj
		} else {
			layer.definitions[definition] = obj
		}
		return nil
	})
	return layer, err
}

func definitionName(file string) string { return strings.TrimSuffix(path.Base(file), ".json") }

func decodeDefinition(file string, doc document, out *Definitions) error {
	name := definitionName(file)
	if strings.HasPrefix(file, "objects/") {
		var object Object
		if err := decodeSource(doc, &object); err != nil {
			return err
		}
		out.Objects[name] = object
	} else {
		var fieldType FieldType
		if err := decodeSource(doc, &fieldType); err != nil {
			return err
		}
		out.FieldTypes[name] = fieldType
	}
	return nil
}

func decodeSource[T any](doc document, out *T) error {
	if err := checkMembers(doc, reflect.TypeFor[T](), ""); err != nil {
		return err
	}
	b, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, out)
}

// encoding/json accepts case-insensitive struct keys and null for scalar values.
// Match the actual wire tags before decoding, so aliases cannot bypass protection.
// Raw settings retain their own JSON structure, including case-sensitive keys.
func checkMembers(value any, typ reflect.Type, location string) error {
	if typ == reflect.TypeFor[json.RawMessage]() {
		return nil
	}
	if value == nil {
		return fmt.Errorf("%s: unexpected null", location)
	}
	if typ.Kind() == reflect.Pointer {
		return checkMembers(value, typ.Elem(), location)
	}
	switch typ.Kind() {
	case reflect.Struct:
		props, ok := value.(document)
		if !ok {
			return fmt.Errorf("%s: expected an object", location)
		}
		fields := make(map[string]reflect.Type, typ.NumField())
		for field := range typ.Fields() {
			name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
			fields[name] = field.Type
		}
		for _, k := range slices.Sorted(maps.Keys(props)) {
			child := location + "/" + escapePointer(k)
			field, ok := fields[k]
			if !ok {
				return fmt.Errorf("%s: unknown member", child)
			}
			if err := checkMembers(props[k], field, child); err != nil {
				return err
			}
		}
	case reflect.Map:
		props, ok := value.(document)
		if !ok {
			return fmt.Errorf("%s: expected an object", location)
		}
		for _, k := range slices.Sorted(maps.Keys(props)) {
			if err := checkMembers(props[k], typ.Elem(), location+"/"+escapePointer(k)); err != nil {
				return err
			}
		}
	case reflect.Slice:
		values, ok := value.([]any)
		if !ok {
			return fmt.Errorf("%s: expected an array", location)
		}
		for i, v := range values {
			if err := checkMembers(v, typ.Elem(), location+"/"+strconv.Itoa(i)); err != nil {
				return err
			}
		}
	}
	return nil
}
