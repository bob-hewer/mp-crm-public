package postgres

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/jsonutil"
)

// members reads the same physical FK or edge table for either public endpoint.
// Deleted rows retain their edges for retention but cannot be returned or linked.
func (t *recordTx) members(anchor records.Ref, field string) ([]records.Ref, error) {
	b, ok := t.cat.RelationBinding(anchor.Object, field)
	if !ok {
		return nil, records.ErrInvalid
	}
	return t.boundMembers(anchor, b)
}
func (t *recordTx) boundMembers(anchor records.Ref, b metadata.RelationBinding) ([]records.Ref, error) {
	grouped, err := t.membersByAnchor([]string{anchor.ID}, b)
	return grouped[anchor.ID], err
}
func (t *recordTx) membersByAnchor(ids []string, b metadata.RelationBinding) (map[string][]records.Ref, error) {
	from, key, value := objectTable(b.OwnerObject), "id", attr(b.OwnerField+"Id")
	if b.OwnerCardinality == "many" || b.OwnerCardinality == "parents" {
		from, key, value = edgeTable(b.OwnerObject, b.OwnerField), "source_id", "target_id"
	}
	if b.Reversed {
		key, value = value, key
	}
	stmt := "SELECT e." + key + "::text,i.object_key,i.id::text FROM " + from + " e JOIN " + accountIdentities + " i ON i.id=e." + value + " LEFT JOIN " + lifecycle + " l ON l.id=i.id WHERE e." + key + " IN (SELECT unnest($1::text[])::uuid) AND (i.object_key='User' OR l.version IS NOT NULL) AND l.deleted_at IS NULL ORDER BY e." + key + ",i.object_key,i.id"
	rows, err := t.Query(t.ctx, stmt, ids)
	if err != nil {
		return nil, err
	}
	grouped := map[string][]records.Ref{}
	var anchor string
	var target records.Ref
	_, err = pgx.ForEachRow(rows, []any{&anchor, &target.Object, &target.ID}, func() error { grouped[anchor] = append(grouped[anchor], target); return nil })
	return grouped, err
}

func (t *recordTx) linkItems(ids []string, object, field string, attrs []metadata.Attribute) (map[string][]records.Item, error) {
	b, _ := t.cat.RelationBinding(object, field)
	members, err := t.membersByAnchor(ids, b)
	if err != nil {
		return nil, err
	}
	grouped := map[string]map[string]bool{}
	for _, refs := range members {
		for _, r := range refs {
			if !slices.Contains(t.defs.Objects[object].Relations[field].Targets, r.Object) {
				return nil, fmt.Errorf("stored relation target does not match %s.%s", object, field)
			}
			if err := t.allow(r.Object, "read"); err != nil {
				return nil, err
			}
			if grouped[r.Object] == nil {
				grouped[r.Object] = map[string]bool{}
			}
			grouped[r.Object][r.ID] = true
		}
	}
	names := map[string]*string{}
	for _, obj := range sortedKeys(grouped) {
		var title string
		if raw := t.defs.Objects[obj].Settings["titleField"]; raw != nil {
			if err := json.Unmarshal(raw, &title); err != nil {
				return nil, err
			}
		}
		if title == "" || !records.ReadableField(t.cat, t.actor, obj, title) || !t.cat.AttributeUse(obj, title).Visible {
			continue
		}
		rows, err := t.Query(t.ctx, "SELECT id::text,"+attr(title)+" FROM "+objectTable(obj)+" WHERE id IN (SELECT unnest($1::text[])::uuid)", sortedKeys(grouped[obj]))
		if err != nil {
			return nil, err
		}
		var id string
		var label *string
		_, err = pgx.ForEachRow(rows, []any{&id, &label}, func() error { names[id] = label; return nil })
		if err != nil {
			return nil, err
		}
	}
	out := map[string][]records.Item{}
	for anchor, refs := range members {
		for _, r := range refs {
			item := records.Item{}
			for _, a := range attrs {
				switch a.Role {
				case "id":
					item[a.Role] = r.ID
				case "type":
					item[a.Role] = r.Object
				case "name":
					if v := names[r.ID]; v != nil {
						item[a.Role] = *v
					} else {
						item[a.Role] = nil
					}
				default:
					return nil, fmt.Errorf("no relation reader for auxiliary role %q", a.Role)
				}
			}
			out[anchor] = append(out[anchor], item)
		}
	}
	return out, nil
}
func (t *recordTx) read(ref records.Ref) (records.Row, error) {
	if !records.ValidID(ref.ID) {
		return records.Row{}, records.ErrInvalid
	}
	page, err := t.readMany(ref.Object, []string{ref.ID})
	if err != nil {
		return records.Row{}, err
	}
	if len(page) == 0 {
		return records.Row{}, records.ErrNotFound
	}
	return page[0], nil
}

type recordPageRow struct {
	row    records.Row
	values map[string]any
}

func (t *recordTx) readMany(object string, ids []string) ([]records.Row, error) {
	if err := t.allow(object, "read"); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return []records.Row{}, nil
	}
	obj := t.defs.Objects[object]
	attrs := map[string][]metadata.Attribute{}
	keys := []string{}
	expr := []string{"o.id::text", "COALESCE(l.version,1)"}
	columns := map[string]bool{}
	for _, a := range t.cat.Attributes(object) {
		if !records.ReadableField(t.cat, t.actor, object, a.Field) || !t.cat.AttributeUse(object, a.Key).Visible || a.Kind == "result" {
			continue
		}
		ft := t.defs.FieldTypes[obj.Fields[a.Field].Type]
		if a.Storage != "column" && ft.Relation == "" {
			continue
		}
		attrs[a.Field] = append(attrs[a.Field], a)
		if ft.Relation != "" {
			continue
		}
		k := a.Key
		if ft.Collection {
			k = a.Field
		}
		if columns[k] {
			continue
		}
		columns[k] = true
		col := "o." + attr(k)
		if a.Kind == "decimal" && !ft.Collection {
			col += "::text"
		}
		keys = append(keys, k)
		expr = append(expr, "to_jsonb("+col+")")
	}
	q := "SELECT " + strings.Join(expr, ",") + " FROM " + objectTable(object) + " o JOIN " + accountIdentities + " i ON i.id=o.id AND i.object_key=$2 LEFT JOIN " + lifecycle + " l ON l.id=o.id WHERE o.id IN (SELECT unnest($1::text[])::uuid) AND " + activeClause(object) + " ORDER BY o.id"
	rows, err := t.Query(t.ctx, q, ids, object)
	if err != nil {
		return nil, err
	}
	scanned, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (recordPageRow, error) {
		var out recordPageRow
		dest := []any{&out.row.ID, &out.row.Version}
		raw := make([]json.RawMessage, len(keys))
		for i := range keys {
			dest = append(dest, &raw[i])
		}
		if err := row.Scan(dest...); err != nil {
			return out, err
		}
		out.values = map[string]any{}
		for i, k := range keys {
			if len(raw[i]) == 0 {
				continue
			}
			v, err := jsonutil.ParseValue(raw[i])
			if err != nil {
				return out, err
			}
			out.values[k] = v
		}
		return out, nil
	})
	if err != nil {
		return nil, err
	}
	links := map[string]map[string][]records.Item{}
	for _, field := range sortedKeys(attrs) {
		if t.defs.FieldTypes[obj.Fields[field].Type].Relation != "" {
			items, err := t.linkItems(ids, object, field, attrs[field])
			if err != nil {
				return nil, err
			}
			links[field] = items
		}
	}
	out := make([]records.Row, 0, len(scanned))
	for _, r := range scanned {
		loaded := records.AuthorizedValues{}
		values := r.values
		for _, field := range sortedKeys(attrs) {
			ft := t.defs.FieldTypes[obj.Fields[field].Type]
			if ft.Relation != "" {
				loaded[field] = links[field][r.row.ID]
				continue
			}
			if ft.Collection {
				loaded[field] = nil
				if values[field] == nil {
					continue
				}
				items, ok := values[field].([]any)
				if !ok {
					return nil, fmt.Errorf("stored %s is not a collection", field)
				}
				for _, v := range items {
					item := records.Item{}
					if len(ft.Attributes) == 1 {
						item[attrs[field][0].Role] = v
					} else {
						tuple, ok := v.(map[string]any)
						if !ok {
							return nil, fmt.Errorf("malformed collection %s", field)
						}
						for _, a := range attrs[field] {
							value, ok := tuple[a.Role]
							if !ok {
								return nil, fmt.Errorf("missing collection role %s.%s", field, a.Role)
							}
							item[a.Role] = value
						}
					}
					loaded[field] = append(loaded[field], item)
				}
			} else {
				item := records.Item{}
				for _, a := range attrs[field] {
					item[a.Role] = values[a.Key]
				}
				loaded[field] = []records.Item{item}
			}
		}
		wire, err := t.projector.Project(object, loaded)
		if err != nil {
			return nil, err
		}
		r.row.Values = wire
		out = append(out, r.row)
	}
	return out, nil
}
