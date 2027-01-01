package postgres

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"path"
	"slices"
	"strings"

	"github.com/gofrs/uuid/v5"
	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
)

//go:embed catalog_schema.sql
var catalogSchema string

//go:embed catalog_references.sql
var catalogReferences string

// Technical keys are immutable within their owner. Never derive an identity
// from a label or list position. Roles and choice catalogs already own UUIDs.
func metadataID(kind, key string) uuid.UUID {
	return uuid.NewV5(uuid.NamespaceURL, "urn:mpcrm:metadata:"+kind+":"+key)
}
func fieldID(object, field string) uuid.UUID { return metadataID("field", object+"."+field) }

type catalogRows struct {
	entities, relations, indexes, definitions, properties [][]any
	roles                                                 metadata.RoleKeys
	references                                            [][]any
	inputs                                                map[string][]boundInput
}

func (r *catalogRows) bind(c *metadata.Catalog) error {
	inputs, err := bindCatalogInputs(c)
	if err != nil {
		return err
	}
	r.inputs = inputs
	defs := c.Definitions()
	r.roles = c.RoleIdentities()
	add := func(id uuid.UUID, kind string, owner any, key string, typ, catalog, physical, value, storage any) {
		r.entities = append(r.entities, []any{id, kind, owner, key, typ, catalog, physical, value, storage})
	}
	for key, id := range r.roles {
		add(uuid.FromStringOrNil(id), "role", nil, key, nil, nil, nil, nil, nil)
	}
	for key, ft := range defs.FieldTypes {
		add(metadataID("type", key), "type", nil, key, nil, nil, nil, ft.Component, ft.Relation)
	}
	add(uuid.FromStringOrNil(metadata.TagCatalogID), "catalog", nil, "tags", nil, nil, nil, nil, nil)
	for id, catalog := range defs.OptionCatalogs {
		owner := uuid.FromStringOrNil(id)
		key := catalog.Key
		if key == "" {
			key = id
		}
		add(owner, "catalog", nil, key, nil, nil, nil, nil, nil)
		var options []json.RawMessage
		if err := json.Unmarshal(catalog.Options, &options); err != nil {
			return err
		}
		for _, raw := range options {
			var option struct{ ID, Key string }
			if json.Unmarshal(raw, &option) != nil {
				if err := json.Unmarshal(raw, &option.Key); err != nil {
					return err
				}
			}
			oid, err := uuid.FromString(option.ID)
			if err != nil {
				oid = metadataID("option", id+"."+option.Key)
			}
			add(oid, "option", owner, option.Key, nil, nil, nil, nil, nil)
		}
	}
	for key, object := range defs.Objects {
		owner := metadataID("object", key)
		add(owner, "object", nil, key, nil, nil, schema.ObjectTable(key), nil, nil)
		for name, f := range object.Fields {
			var catalog, physical any
			if id := c.OptionSource(key, name); id != "" {
				catalog = uuid.FromStringOrNil(id)
			}
			if b, ok := c.RelationBinding(key, name); ok && b.OwnerCardinality == "many" {
				physical = schema.RelationTable(b.OwnerObject, b.OwnerField)
			}
			add(fieldID(key, name), "field", owner, name, metadataID("type", f.Type), catalog, physical, nil, nil)
		}
		for _, attr := range c.Attributes(key) {
			var physical any
			if attr.Storage == "column" || attr.Storage == "reference" && attr.Role == "id" && !defs.FieldTypes[object.Fields[attr.Field].Type].Collection {
				physical = schema.AttributeColumn(attr.Key)
			}
			add(metadataID("attribute", key+"."+attr.Key), "attribute", fieldID(key, attr.Field), attr.Key, nil, nil, physical, attr.Kind, attr.Storage)
		}
		for name, rel := range object.Relations {
			binding, _ := c.RelationBinding(key, name)
			for i, target := range rel.Targets {
				var inverse any
				if opposite := binding.InverseFor(target); opposite != "" {
					inverse = fieldID(target, opposite)
				}
				if binding.Reversed {
					inverse = fieldID(binding.OwnerObject, binding.OwnerField)
				}
				r.relations = append(r.relations, []any{fieldID(key, name), i, metadataID("object", target), inverse, rel.CascadeDelete})
			}
		}
		indexes := c.Indexes(key)
		for _, idx := range indexes.Fields {
			id := metadataID("index", key+"."+idx.Field)
			r.indexes = append(r.indexes, []any{id, 0, owner, fieldID(key, idx.Field), idx.Unique, idx.Dedup})
		}
		for _, g := range indexes.Groups {
			id := metadataID("group", fmt.Sprintf("%s.%d", key, g.ID))
			for i, f := range g.Fields {
				r.indexes = append(r.indexes, []any{id, i, owner, fieldID(key, f), g.Unique, g.Dedup})
			}
		}
	}
	return nil
}

func (r *catalogRows) layer(factory bool, docs metadata.Documents) (metadata.Documents, error) {
	canonical := metadata.Documents{}
	for name, raw := range docs {
		section, key := path.Dir(name), strings.TrimSuffix(path.Base(name), ".json")
		doc, format, revision, err := metadata.DecodeSourceFile(name, raw)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		var entity uuid.UUID
		switch section {
		case "definition/objects", "protection/objects", "acl/objects":
			entity = metadataID("object", key)
		case "definition/field-types", "protection/field-types":
			entity = metadataID("type", key)
		case "definition/catalogs":
			entity = uuid.FromStringOrNil(key)
		case "acl/roles":
			entity = uuid.FromStringOrNil(r.roles[key])
		case "acl/admin", "acl/files", "definition/messages":
			kind := path.Base(section)
			entity = metadataID(kind, key)
			if factory || kind == "messages" {
				r.entities = append(r.entities, []any{entity, kind, nil, key, nil, nil, nil, nil, nil})
			}
		default:
			return nil, fmt.Errorf("unsupported metadata section %q", section)
		}
		if revision == 0 {
			return nil, fmt.Errorf("%s: missing revision", name)
		}
		canonical[name], err = metadata.CanonicalDocument(doc, format, int(revision))
		if err != nil {
			return nil, err
		}
		r.definitions = append(r.definitions, []any{factory, section, entity, format, int(revision)})
		var split func([]string, any) error
		split = func(parts []string, value any) error {
			// Keep each predicate tree atomic but store independent conditions
			// and validation text on their own field-bound property rows.
			setting := section == "definition/objects" && len(parts) > 1 && parts[len(parts)-2] == "settings"
			rules := len(parts) == 4 && parts[0] == "fields" && (parts[3] == "rules" || parts[3] == "filters")
			if children, ok := value.(map[string]any); ok && len(children) > 0 && (!setting || rules) {
				for k, v := range children {
					if err := split(append(parts, k), v); err != nil {
						return err
					}
				}
				return nil
			}
			var field, role, attribute, resource, level, action, scope, flag, label, structured any
			if (section == "definition/objects" || section == "protection/objects") && len(parts) >= 2 && (parts[0] == "fields" || parts[0] == "relations") {
				field = fieldID(key, parts[1])
			}
			if section == "acl/objects" || section == "acl/admin" || section == "acl/files" {
				if section != "acl/objects" {
					resource = entity
				}
				grant := parts
				if len(parts) >= 2 && parts[0] == "grants" {
					// The first supported ACL format used UUID/action/scope keys.
					grant = append(strings.Split(parts[1], "/"), parts[2:]...)
					role = uuid.FromStringOrNil(grant[0])
				} else if id := r.roles[parts[0]]; id != "" {
					role = uuid.FromStringOrNil(id)
				}
				if role != nil && len(grant) >= 2 {
					action = grant[1]
				}
				if section == "acl/objects" && role != nil && len(grant) >= 3 {
					scope = grant[2]
					if len(grant) == 4 && grant[3] == "fields" {
						// Preserve the distinction between no property (all fields)
						// and an explicitly empty set (no fields). Membership and
						// order live exclusively in the foreign-key rows.
						if names, ok := value.([]any); ok {
							for i, item := range names {
								name, ok := item.(string)
								if !ok {
									return fmt.Errorf("invalid grant field for %s", key)
								}
								r.references = append(r.references, []any{factory, section, entity, slices.Clone(parts), i, fieldID(key, name), nil})
							}
							value = []any{}
						}
					}
					if len(grant) == 5 {
						switch grant[3] {
						case "fieldAccess":
							field = fieldID(key, grant[4])
						case "attributeAccess":
							attribute = metadataID("attribute", key+"."+grant[4])
						}
						switch v := value.(type) {
						case string:
							level = v
						case bool:
							if v {
								level = "all"
							} else {
								level = "none"
							}
						}
					}
				}
				if section == "acl/objects" && len(parts) == 1 {
					switch strings.TrimPrefix(parts[0], "$") {
					case "ownerField", "groupField":
						if name, ok := value.(string); ok && name != "" {
							field = fieldID(key, name)
						}
					}
				}
			}
			if section == "acl/roles" {
				role = entity
				if len(parts) == 3 {
					switch parts[0] {
					case "files", "admin":
						resource = metadataID(parts[0], parts[1])
						action = parts[2]
					case "objects":
						if parts[1] == "actions" {
							action = parts[2]
							scope = value
						}
					}
				}
			}
			if section == "definition/objects" {
				refs := r.inputs[key+metadata.SourcePointer(parts...)]
				if len(parts) == 2 && parts[0] == "settings" {
					for _, name := range metadata.ObjectSettingFields(parts[1], value) {
						refs = append(refs, boundInput{field: fieldID(key, name)})
					}
				}
				for i, ref := range refs {
					r.references = append(r.references, []any{factory, section, entity, slices.Clone(parts), i, ref.field, ref.attribute})
				}
			}
			switch v := value.(type) {
			case bool:
				flag = v
			case string:
				label = v
			default:
				data, err := json.Marshal(value)
				if err != nil {
					return err
				}
				structured = data
			}
			r.properties = append(r.properties, []any{factory, section, entity, slices.Clone(parts), field, role, attribute, resource, level, action, scope, flag, label, structured})
			return nil
		}
		for k, v := range doc {
			if err := split([]string{k}, v); err != nil {
				return nil, err
			}
		}
	}
	return canonical, nil
}

func (r *catalogRows) insert(ctx context.Context, tx pgx.Tx) error {
	for _, part := range []struct {
		name, columns string
		values        [][]any
	}{
		{"entities", "id kind owner_id key type_id catalog_id physical_name value_kind storage", r.entities},
		{"relations", "field_id position target_id inverse_id cascade_delete", r.relations},
		{"index_members", "index_id position object_id field_id is_unique deduplicate", r.indexes},
		{"definitions", "factory section entity_id format revision", r.definitions},
		{"properties", "factory section entity_id path field_id role_id attribute_id resource_id access_level action scope flag label structured", r.properties},
		{"property_references", "factory section entity_id path position field_id attribute_id", r.references},
	} {
		if _, err := tx.CopyFrom(ctx, pgx.Identifier{"mpcrm_metadata", part.name}, strings.Fields(part.columns), pgx.CopyFromRows(part.values)); err != nil {
			return fmt.Errorf("write metadata %s: %w", part.name, err)
		}
	}
	return nil
}
