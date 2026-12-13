package records

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

// Item contains the roles of one loaded value. CRM readers must
// establish authorization for the entire field and any referenced display values.
type Item map[string]any

// RelationLabel keeps a target's optional image with its own display name.
// It is used only while projecting current links, never as a writable value.
type RelationLabel struct {
	Name               *string
	Avatar, Cover      *fieldtypes.ImageVariant
	AvatarRequiresOpen bool // A trashed source cannot authorize a thumbnail download.
}

// AuthorizedValues contains only the logical fields approved by the caller.
// An omitted field is never synthesized, even if it is normally present in records.
type AuthorizedValues map[string][]Item

type Projector struct {
	objects map[string]map[string]*fieldBinding
}

type fieldBinding struct {
	attributes  []metadata.Attribute
	cardinality string
	compound    bool
	visible     bool
	multiple    bool
	targets     []string
}

// NewProjector prepares the read shapes once per catalog revision. It needs no
// database handle and cannot discover, load or authorize any additional values.
func NewProjector(c *metadata.Catalog) *Projector {
	d := c.Definitions()
	p := &Projector{objects: make(map[string]map[string]*fieldBinding, len(d.Objects))}
	for name, obj := range d.Objects {
		if !c.ObjectUse(name).Visible {
			continue
		}
		fields := make(map[string]*fieldBinding, len(obj.Fields))
		for key, field := range obj.Fields {
			ft := d.FieldTypes[field.Type]
			fields[key] = &fieldBinding{
				cardinality: ft.Relation,
				compound:    len(ft.Attributes) > 1, visible: c.FieldUse(name, key).Visible,
				multiple: ft.Collection || ft.Relation == "many" || ft.Relation == "parents",
				targets:  obj.Relations[key].Targets,
			}
		}
		for _, attr := range c.Attributes(name) {
			// A calculated result may be configured before a runtime resolves its value type.
			// Supplying a null or an arbitrary value cannot substitute for that resolution.
			if attr.Kind == "result" {
				calc, ok := c.Computation(name, attr.Field)
				if !ok {
					continue
				}
				attr.Kind = calc.Program.Result
			}
			if !c.AttributeUse(name, attr.Key).Visible {
				continue
			}
			fields[attr.Field].attributes = append(fields[attr.Field].attributes, attr)
		}
		p.objects[name] = fields
	}
	return p
}

// Project flattens the attributes of singular fields and keeps multiple values
// grouped by item. There is no implicit zip between parallel arrays.
func (p *Projector) Project(object string, loaded AuthorizedValues) (map[string]any, error) {
	return p.ProjectFields(object, loaded, nil)
}

// ProjectFields applies the actor's row-dependent attribute visibility to each
// output key, including roles inside a collection item. A fully hidden field
// must not reveal that the collection exists or how many members it contains.
func (p *Projector) ProjectFields(object string, loaded AuthorizedValues, visible func(field, attribute string) bool) (map[string]any, error) {
	return p.projectFields(nil, object, loaded, visible)
}

// ProjectRow adds navigation hints only to current record responses. Historical
// values have no current navigation decision. An item containing just a name
// never carries the identity of the linked record.
func (p *Projector) ProjectRow(row *Row, object string, loaded AuthorizedValues, visible func(string, string) bool) error {
	var err error
	row.RelationAccess = nil
	row.Values, err = p.projectFields(row, object, loaded, visible)
	return err
}

func (p *Projector) projectFields(row *Row, object string, loaded AuthorizedValues, visible func(string, string) bool) (map[string]any, error) {
	fields, ok := p.objects[object]
	if !ok {
		return nil, fmt.Errorf("unknown object %q", object)
	}
	out := make(map[string]any, len(loaded))
	for key, items := range loaded {
		binding := fields[key]
		if binding == nil || !binding.visible || len(binding.attributes) == 0 {
			return nil, fmt.Errorf("field %q on object %q is unavailable for projection", key, object)
		}
		if visible != nil && !slices.ContainsFunc(binding.attributes, func(a metadata.Attribute) bool { return visible(key, a.Key) }) {
			continue
		}
		if err := binding.project(row, key, items, out, visible); err != nil {
			return nil, fmt.Errorf("field %s.%s: %w", object, key, err)
		}
	}
	return out, nil
}

func (b *fieldBinding) project(row *Row, key string, items []Item, out map[string]any, visible func(string, string) bool) error {
	if !b.multiple && len(items) > 1 {
		return fmt.Errorf("singular field received %d items", len(items))
	}
	if len(items) == 0 && !b.multiple {
		for _, a := range b.attributes {
			if visible == nil || visible(key, a.Key) {
				out[a.Key] = nil
			}
		}
		return nil
	}
	var list []any
	if b.multiple {
		list = make([]any, 0, len(items))
	}
	for i, item := range items {
		_, hasName := item["name"]
		link := row != nil && b.cardinality != ""
		labelOnly := link && hasName && len(item) == 1
		if !labelOnly && len(item) != len(b.attributes) {
			return fmt.Errorf("item %d has the wrong set of roles", i)
		}
		var tuple map[string]any
		if b.multiple && b.compound {
			tuple = make(map[string]any, len(b.attributes))
		}
		var hasID, hasType, projected bool
		var label RelationLabel
		for _, a := range b.attributes {
			if labelOnly && a.Role != "name" {
				continue
			}
			if visible != nil && !visible(key, a.Key) {
				continue
			}
			value, exists := item[a.Role]
			if !exists {
				return fmt.Errorf("item %d is missing role %q", i, a.Role)
			}
			if link && a.Role == "name" {
				if display, ok := value.(RelationLabel); ok {
					label = display
					value = nil
					if display.Name != nil {
						value = *display.Name
					}
				}
			}
			role, kind := a.Role, a.Kind
			// A plural relation template describes an aggregate JSON attribute.
			// Each supplied item still has one typed identity, label and target.
			if b.cardinality == "many" || b.cardinality == "parents" {
				switch role {
				case "id":
					kind = "uuid"
				case "name":
					kind = "text"
				case "type":
					if b.cardinality == "parents" {
						kind, role = "text", "parentType"
					}
				}
			}
			value, ok := scalar(kind, value)
			if !ok {
				return fmt.Errorf("item %d role %q has an invalid %s value", i, a.Role, kind)
			}
			if a.Role == "type" && (b.cardinality == "parent" || b.cardinality == "parents") {
				target, ok := value.(string)
				if !ok || !slices.Contains(b.targets, target) {
					return fmt.Errorf("item %d has an invalid target type", i)
				}
			}
			if a.Role == "id" && b.cardinality != "" && (value == nil || value == "") {
				return fmt.Errorf("item %d lacks a reference identity", i)
			}
			projected = true
			if a.Role == "id" {
				hasID = true
			}
			if a.Role == "type" {
				hasType = true
			}
			switch {
			case !b.multiple:
				out[a.Key] = value
			case tuple != nil:
				tuple[role] = value
			default:
				list = append(list, value)
			}
		}
		if link {
			if !projected {
				continue
			}
			polymorphic := b.cardinality == "parent" || b.cardinality == "parents"
			canOpen := hasID && (!polymorphic || hasType)
			if !canOpen {
				label.Cover = nil
				if label.AvatarRequiresOpen {
					label.Avatar = nil
				}
			}
			if b.multiple {
				tuple["canOpen"] = canOpen
				if label.Avatar != nil {
					tuple["avatar"] = imageVariantValue(label.Avatar)
				}
				if label.Cover != nil {
					tuple["cover"] = imageVariantValue(label.Cover)
				}
			} else {
				if row.RelationAccess == nil {
					row.RelationAccess = make(map[string]RelationAccess)
				}
				row.RelationAccess[key] = RelationAccess{CanOpen: canOpen, Avatar: label.Avatar, Cover: label.Cover}
			}
		}
		if tuple != nil {
			list = append(list, tuple)
		}
	}
	if b.multiple {
		out[key] = list
	}
	return nil
}

// A multi-link lives inside Values, which graphs copy as plain JSON data.
func imageVariantValue(v *fieldtypes.ImageVariant) map[string]any {
	return map[string]any{"id": v.ID, "width": v.Width, "height": v.Height}
}

var numberGrammar = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(\.[0-9]+)?([Ee][+-]?[0-9]+)?$`)

// Only JSON data may cross this boundary. In particular a database row, an
// arbitrary struct with exported fields or a custom marshaler is never a value.
func copyJSON(value any, depth int) (any, bool) { return copyJSONValue(value, depth, false) }

// Drafts may hold temporarily invalid input. A stored JSON value must also
// survive the JSONB and browser round trip.
func copyJSONValue(value any, depth int, stored bool) (any, bool) {
	validString := func(s string) bool { return !stored || utf8.ValidString(s) && !strings.ContainsRune(s, 0) }
	validFloat := func(n float64) bool {
		return !math.IsNaN(n) && !math.IsInf(n, 0) && (!stored || n != math.Trunc(n) || math.Abs(n) <= float64(MaxSafeInteger))
	}
	switch v := value.(type) {
	case nil, bool:
		return v, true
	case string:
		return v, validString(v)
	case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64:
		_, ok := safeInteger(v)
		return v, !stored || ok
	case float32:
		return v, validFloat(float64(v))
	case float64:
		return v, validFloat(v)
	case json.Number:
		if !numberGrammar.MatchString(v.String()) {
			return nil, false
		}
		if stored {
			n, e := strconv.ParseFloat(v.String(), 64)
			if e != nil || !validFloat(n) {
				return nil, false
			}
		}
		return v, true
	case json.RawMessage:
		parsed, err := jsonutil.ParseValue(v)
		if err != nil {
			return nil, false
		}
		return copyJSONValue(parsed, depth, stored)
	case map[string]any:
		if v == nil {
			return nil, true
		}
		if depth >= 32 {
			return nil, false
		}
		out := make(map[string]any, len(v))
		for key, item := range v {
			if !validString(key) {
				return nil, false
			}
			child, ok := copyJSONValue(item, depth+1, stored)
			if !ok {
				return nil, false
			}
			out[key] = child
		}
		return out, true
	case []any:
		if v == nil {
			return nil, true
		}
		if depth >= 32 {
			return nil, false
		}
		out := make([]any, len(v))
		for i, item := range v {
			child, ok := copyJSONValue(item, depth+1, stored)
			if !ok {
				return nil, false
			}
			out[i] = child
		}
		return out, true
	default:
		return nil, false
	}
}
