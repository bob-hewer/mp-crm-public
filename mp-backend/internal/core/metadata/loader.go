package metadata

import (
	"crypto/sha256"
	"encoding/hex"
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
)

// Load compiles a fresh catalogue from packaged factory files and optional instance overrides.
// Callers choose the two filesystem roots independently; only factory files can grant changes.
func Load(factory, custom fs.FS) (*Catalog, error) {
	return LoadWithRoleKeys(factory, custom, nil)
}

// LoadWithRoleKeys resolves authored role names once while loading the catalogue.
func LoadWithRoleKeys(factory, custom fs.FS, roles RoleKeys) (*Catalog, error) {
	return LoadChangesWithRoleKeys(factory, custom, nil, nil, roles)
}

// LoadObjects compiles proposed instance object documents without modifying their files.
func LoadObjects(factory, custom fs.FS, objects map[string]json.RawMessage) (*Catalog, error) {
	return LoadChanges(factory, custom, objects, nil)
}

// LoadChanges overlays proposed file deltas on disk without writing them. A
// present nil entry removes that override and exposes its factory baseline.
func LoadChanges(factory, custom fs.FS, objects, policies map[string]json.RawMessage) (*Catalog, error) {
	return LoadChangesWithRoleKeys(factory, custom, objects, policies, nil)
}

// LoadChangesWithRoleKeys resolves both persisted and proposed ACL files against one role directory.
func LoadChangesWithRoleKeys(factory, custom fs.FS, objects, policies map[string]json.RawMessage, roles RoleKeys) (*Catalog, error) {
	return LoadPublication(factory, custom, objects, policies, nil, nil, nil, roles)
}

func (definitions sourceDefinitions) compileCatalog(roles RoleKeys, compiler Compiler) (*Catalog, error) {
	if len(definitions.roleDefinitions) > 0 {
		b, err := json.Marshal(definitions.roleDefinitions)
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256(b)
		definitions.RoleDefinitionsDigest = hex.EncodeToString(sum[:])
	}
	catalog, err := compiler.Compile(definitions.Definitions)
	if err != nil {
		return nil, err
	}
	if definitions.installProtectedInverses(catalog) {
		catalog, err = compiler.Compile(definitions.Definitions)
		if err != nil {
			return nil, err
		}
	}
	catalog.installationObjects = definitions.installationObjects
	if err := catalog.validateStandardLinks(); err != nil {
		return nil, err
	}
	// A factory definition must never be round-tripped as an installation
	// object. Retain only the override already filtered by trusted policies.
	for key := range catalog.definitions.Objects {
		if catalog.InstanceObject(key) || !catalog.ObjectAccess(key).Open {
			continue
		}
		if catalog.overrideSources == nil {
			catalog.overrideSources = make(map[string]json.RawMessage)
		}
		delta := definitions.overrides[key]
		if delta == nil {
			delta = document{}
		}
		raw, err := json.Marshal(delta)
		if err != nil {
			return nil, err
		}
		catalog.overrideSources[key] = raw
	}
	catalog.factoryCatalogs = definitions.factoryCatalogs
	for field, binding := range catalog.sharedOptions {
		if source, ok := catalog.factoryCatalogs[binding.id]; ok && field != source && !catalog.listedFieldAccess(source.object, source.field).Visible {
			return nil, AtObjectSource(field.object, ErrChangeForbidden)
		}
	}
	catalog.roleKeys, err = indexRoleKeys(roles)
	if err != nil {
		return nil, err
	}
	for key := range definitions.roleDefinitions {
		if catalog.roleKeys.byKey[key] == "" {
			return nil, &SourceFileError{File: RoleDefinitionPath(key), Err: fmt.Errorf("role has no registered identity")}
		}
	}
	if err := catalog.checkRelationAuthoring(definitions.factoryBindings); err != nil {
		return nil, err
	}
	policies, err := catalog.combineACL(definitions.defaultACL, definitions.factoryACL, definitions.instanceACL)
	if err != nil {
		return nil, err
	}
	catalog.resourcePolicies, err = catalog.combineResourceACL(definitions.factoryResources, definitions.instanceResources)
	if err != nil {
		return nil, err
	}
	if err := catalog.installACL(policies); err != nil {
		return nil, err
	}
	return catalog.WithRoleDefinitions(definitions.roleDefinitions), nil
}

type document = map[string]any

type sourceLayer struct {
	messages        map[string]map[string]string
	catalogs        map[string]OptionCatalog
	roleDefinitions map[string]RoleTemplate
	defaults        document
	definitions     map[string]document
	protection      map[string]document
	policies        map[string]document
	resources       map[string]document
}

func readDefinitions(factory, custom fs.FS) (sourceDefinitions, error) {
	return readObjectDefinitions(factory, custom, nil)
}

func readObjectDefinitions(factory, custom fs.FS, objects map[string]json.RawMessage) (sourceDefinitions, error) {
	return readChanges(factory, custom, objects, nil)
}

func readChanges(factory, custom fs.FS, objects, policies map[string]json.RawMessage, catalogChanges ...map[string]json.RawMessage) (sourceDefinitions, error) {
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
		doc, err := parseSourceDocument(objects[key])
		if err != nil {
			return sourceDefinitions{}, fmt.Errorf("%w: %w", ErrInvalidChange, AtObjectSource(key, err))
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
		doc, err := parseFileDocument(ObjectACLPath(key), policies[key])
		if err != nil {
			return sourceDefinitions{}, fmt.Errorf("%w: invalid ACL override: %w", ErrInvalidChange, err)
		}
		instance.policies[key] = doc
	}
	// Derive the same factory catalog keys during preview and after a restart,
	// including when an installation catalog changes its own key.
	for _, changes := range catalogChanges {
		for id, raw := range changes {
			list, err := decodeCatalog(id, raw)
			if err != nil {
				return sourceDefinitions{}, fmt.Errorf("%w: catalog %s: %w", ErrInvalidChange, id, err)
			}
			if instance.catalogs == nil {
				instance.catalogs = map[string]OptionCatalog{}
			}
			instance.catalogs[id] = list
		}
	}
	result := Definitions{Messages: instance.messages, OptionCatalogs: instance.catalogs, FieldTypes: map[string]FieldType{}, Objects: map[string]Object{}, Protection: map[string]ManagerProtection{}}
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
			NormalizeCreationSettings(patch)
			filtered, delta, err := filterObjectDocument(base.definitions[file], patch, result, name, added[file])
			if err != nil {
				return sourceDefinitions{}, fmt.Errorf("custom %w", &SourceFileError{"definition/" + file, err})
			}
			overrides[name] = delta
			patch = filtered
		}
		if err := decodeDefinition(file, patch, &result); err != nil {
			return sourceDefinitions{}, fmt.Errorf("custom %w", &SourceFileError{"definition/" + file, err})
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
	installationObjects := map[string]bool{}
	for name := range result.Objects {
		if _, shipped := base.definitions["objects/"+name+".json"]; !shipped {
			installationObjects[name] = true
		} else if result.Objects[name].Deleted() {
			return sourceDefinitions{}, AtObjectSource(name, AtSourcePath("/settings/deleted", ErrChangeForbidden))
		}
	}
	factoryCatalogs, err := installFactoryCatalogs(&result, base.definitions)
	if err != nil {
		return sourceDefinitions{}, err
	}
	return sourceDefinitions{factoryCatalogs: factoryCatalogs, roleDefinitions: instance.roleDefinitions, installationObjects: installationObjects, Definitions: result, factoryBindings: factoryBindings, defaultACL: base.defaults, factoryACL: base.policies, instanceACL: instance.policies, factoryResources: base.resources, instanceResources: instance.resources, overrides: overrides}, nil
}

// CollectInstanceFiles checks the same tree as the compiler, including
// unexpected empty directories and files that a JSON-only walk would miss.
func CollectInstanceFiles(root fs.FS) (map[string][]byte, error) {
	files := map[string][]byte{}
	err := walkLayer(root, false, func(file string) error {
		if !strings.HasSuffix(file, ".json") {
			return fmt.Errorf("%s: expected a JSON metadata file", file)
		}
		raw, err := fs.ReadFile(root, file)
		if err == nil {
			files[file] = raw
		}
		return err
	})
	return files, err
}

func walkLayer(root fs.FS, factory bool, visit func(string) error) error {
	if root == nil {
		return nil
	}
	return fs.WalkDir(root, ".", func(file string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			return fmt.Errorf("%s: symlink is not a metadata entry", file)
		}
		if entry.IsDir() {
			if resourceACLDirectory(file) || (!factory && (file == CatalogDirectory || file == MessageDirectory)) {
				return nil
			}
			switch file {
			case ".", "acl", RoleDefinitionDirectory, ObjectACLDirectory, "definition", "definition/field-types", "definition/objects":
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
		return visit(file)
	})
}

func readLayer(root fs.FS, factory bool) (sourceLayer, error) {
	layer := sourceLayer{roleDefinitions: map[string]RoleTemplate{}, definitions: map[string]document{}, protection: map[string]document{}, policies: map[string]document{}, resources: map[string]document{}}
	err := walkLayer(root, factory, func(file string) error {
		var err error
		if !factory && path.Dir(file) == MessageDirectory {
			locale, ok := strings.CutSuffix(path.Base(file), ".json")
			if !ok || !MessageLocale(locale) {
				return fmt.Errorf("invalid message file %s", file)
			}
			raw, err := fs.ReadFile(root, file)
			if err != nil {
				return err
			}
			return readMessages(&layer.messages, locale, raw)
		}
		if !factory && path.Dir(file) == CatalogDirectory {
			id, ok := strings.CutSuffix(path.Base(file), ".json")
			if !ok || !ValidCatalogID(id) {
				return fmt.Errorf("invalid catalog file %s", file)
			}
			raw, err := fs.ReadFile(root, file)
			if err != nil {
				return err
			}
			item, err := decodeCatalog(id, raw)
			if err != nil {
				return &SourceFileError{File: file, Err: err}
			}
			if layer.catalogs == nil {
				layer.catalogs = map[string]OptionCatalog{}
			}
			layer.catalogs[id] = item
			return nil
		}
		if resourceACLDirectory(path.Dir(file)) {
			key, ok := strings.CutSuffix(path.Base(file), ".json")
			if !ok || !validIdentifier(key, fieldName) {
				return fmt.Errorf("%s: expected a named resource ACL", file)
			}
			layer.resources[file], err = readDocument(root, file)
			return err
		}
		if file == GeneralRoleTemplatePath && factory {
			if layer.defaults != nil {
				return fmt.Errorf("multiple General role templates")
			}
			template, err := ReadGeneralRoleTemplate(root)
			if err != nil {
				return err
			}
			layer.defaults = template.ObjectPolicy(GeneralRoleKey)
			return nil
		}
		if !factory && path.Dir(file) == RoleDefinitionDirectory {
			key, ok := strings.CutSuffix(path.Base(file), ".json")
			if !ok || !ValidRoleKey(key) {
				return fmt.Errorf("invalid role definition path %s", file)
			}
			raw, err := fs.ReadFile(root, file)
			if err != nil {
				return err
			}
			t, err := DecodeRoleDefinition(key, raw)
			if err != nil {
				return err
			}
			layer.roleDefinitions[key] = t
			return nil
		}
		if file == defaultACLPath && factory {
			if layer.defaults != nil {
				return fmt.Errorf("multiple General role templates")
			}
			layer.defaults, err = readDocument(root, file)
			return err
		}
		if key, ok := strings.CutPrefix(file, ObjectACLDirectory+"/"); ok {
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
		obj, err := parseSourceDocument(data)
		if err != nil {
			return &SourceFileError{file, err}
		}
		if factory && dir == "objects/" {
			if policy {
				normalizeCreationProtection(obj)
			} else {
				NormalizeCreationSettings(obj)
			}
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
		return AtSourcePath(location, InvalidSetting("unexpected_null", nil, errors.New("unexpected null")))
	}
	if typ.Kind() == reflect.Pointer {
		return checkMembers(value, typ.Elem(), location)
	}
	switch typ.Kind() {
	case reflect.Struct:
		props, ok := value.(document)
		if !ok {
			return AtSourcePath(location, expectedSettingType("object", errors.New("expected an object")))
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
				return AtSourcePath(child, InvalidSetting("unknown_member", nil, errors.New("unknown member")))
			}
			if err := checkMembers(props[k], field, child); err != nil {
				return err
			}
		}
	case reflect.Map:
		props, ok := value.(document)
		if !ok {
			return AtSourcePath(location, expectedSettingType("object", errors.New("expected an object")))
		}
		for _, k := range slices.Sorted(maps.Keys(props)) {
			if err := checkMembers(props[k], typ.Elem(), location+"/"+escapePointer(k)); err != nil {
				return err
			}
		}
	case reflect.String:
		if typ.Implements(reflect.TypeFor[json.Unmarshaler]()) || reflect.PointerTo(typ).Implements(reflect.TypeFor[json.Unmarshaler]()) {
			return nil
		}
		if _, ok := value.(string); !ok {
			return AtSourcePath(location, expectedSettingType("text", errors.New("expected a string")))
		}
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		n, ok := value.(json.Number)
		if !ok {
			return AtSourcePath(location, expectedSettingType("integer", errors.New("expected an integer")))
		}
		if _, err := strconv.ParseInt(string(n), 10, typ.Bits()); err != nil {
			return AtSourcePath(location, InvalidSetting("value_out_of_range", nil, errors.New("expected an in-range integer")))
		}
	case reflect.Bool:
		if _, ok := value.(bool); !ok {
			return AtSourcePath(location, expectedSettingType("boolean", errors.New("expected a boolean")))
		}
	case reflect.Slice:
		values, ok := value.([]any)
		if !ok {
			return AtSourcePath(location, expectedSettingType("array", errors.New("expected an array")))
		}
		itemKey := ""
		if typ.Elem() == reflect.TypeFor[AttributeTemplate]() {
			itemKey = "role"
		}
		for i, v := range values {
			if err := checkMembers(v, typ.Elem(), ""); err != nil {
				return prefixSourcePath(location, sourceArrayIndex("/"+strconv.Itoa(i), itemKey, err))
			}
		}
	}
	return nil
}

func normalizeCreationProtection(obj document) {
	settings, _ := obj["settings"].(document)
	renameCreation(settings, "/settings/allowManualCreate", "/settings/allowCreateManual")
	fields, _ := obj["fields"].(document)
	for _, raw := range fields {
		field, _ := raw.(document)
		props, _ := field["settings"].(document)
		renameCreation(props, "/settings/allowCreate", "/settings/allowCreateRelation")
		delete(props, "/settings/disabledCreateTargets")
	}
}
