package workflows

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// ReadQuery selects one bounded page. A missing query keeps a read strictly
// single-record, including when its ID binding fails to resolve.
type ReadQuery struct {
	Filter json.RawMessage     `json:"filter,omitempty"`
	Sort   []records.QuerySort `json:"sort,omitempty"`
	Limit  int                 `json:"limit,omitempty"`
	Offset int                 `json:"offset,omitempty"`
}

func (q ReadQuery) valid() bool {
	if q.Limit < 0 || q.Limit > records.MaxRequestRecords || q.Offset < 0 || q.Offset > 1_000_000 || len(q.Sort) > 5 {
		return false
	}
	seen := map[string]bool{}
	for _, sort := range q.Sort {
		if sort.Field == "" || seen[sort.Field] {
			return false
		}
		seen[sort.Field] = true
	}
	_, err := expressions.Parse(q.Filter, "")
	return err == nil
}

func (q ReadQuery) Selection(fields []string) records.Query {
	// A nil record projection means "read all fields". An empty selection
	// in a workflow must return just the authorized identities and versions.
	avatar := false
	return records.Query{Fields: append([]string{}, fields...), IncludeAvatar: &avatar, IncludeTotal: true,
		Filter: q.Filter, Sort: q.Sort, Limit: q.Limit, LiveOffset: q.Offset}
}

// A page item and a single record expose the same typed columns. Only
// non-polymorphic relations have an unambiguous ID or list of IDs.
func (n Node) readKinds(c *metadata.Catalog) map[string]string {
	columns := map[string]string{"id": "uuid", "version": "integer"}
	for _, key := range n.Fields {
		kind := FieldKind(c, n.Object, key)
		if kind == "" || columns[key] != "" {
			return nil
		}
		columns[key] = kind
		_, typ, _ := c.RecordField(n.Object, key)
		switch typ.Relation {
		case "one":
			columns[key+".id"] = "uuid"
		case "many":
			columns[key+".ids"] = "uuid[]"
		}
	}
	return columns
}

func (n Node) declareRead(c *metadata.Catalog, f Frame, id string) string {
	if n.Query == nil {
		if !f.accepts(n.ID, "uuid") || !c.ObjectUse(n.Object).Visible {
			return "id"
		}
	} else if !n.ID.empty() || !c.ObjectUse(n.Object).Visible || len(n.Fields) > 1000 {
		return "query"
	}
	columns := n.readKinds(c)
	if columns == nil {
		return "fields"
	}
	if n.Query == nil {
		for key, kind := range columns {
			f.Put(id+"."+key, kind, nil)
		}
		return ""
	}
	// Persist the checked item schema across worker restarts. These are type
	// descriptors, never independent bindings or copies of the column data.
	for key, kind := range columns {
		f[id+".items[]."+key] = expressions.Value{Kind: kind, Inaccessible: true}
	}
	f.Put(id+".items", "json[]", nil)
	f.Put(id+".ids", "uuid[]", nil)
	f.Put(id+".count", "integer", nil)
	f.Put(id+".total", "integer", nil)
	return ""
}

// Only use the authorized record projection. Never query link tables to
// fill hidden endpoints, or mistake a field suppressed by ACLs for a null.
func (n Node) projectedRow(c *metadata.Catalog, row records.Row) (map[string]any, error) {
	data := map[string]any{"id": row.ID, "version": row.Version}
	for _, key := range n.Fields {
		_, typ, _ := c.RecordField(n.Object, key)
		attr := key
		if typ.Relation == "one" {
			attr += "Id"
		}
		if value, ok := row.Values[attr]; ok {
			data[key] = value
			continue
		}
		// Composite fields are projected under generated attribute keys.
		// Preserve only the roles the actor could read.
		tuple := map[string]any{}
		for _, attribute := range typ.Attributes {
			if value, ok := row.Values[key+attribute.Suffix]; ok {
				tuple[attribute.Role] = value
			}
		}
		if len(tuple) == 0 || typ.Relation == "one" {
			return nil, records.ErrForbidden
		}
		data[key] = tuple
	}
	return data, nil
}

func (f Frame) putColumn(path, key, kind string, row map[string]any) error {
	field, endpoint, _ := strings.Cut(key, ".")
	value := row[field]
	if endpoint == "ids" && row != nil {
		items, ok := value.([]any)
		if !ok {
			return records.ErrInvalid
		}
		ids := make([]any, 0, len(items))
		for _, item := range items {
			link, _ := item.(map[string]any)
			id, _ := link["id"].(string)
			if !records.ValidID(id) {
				return records.ErrInvalid
			}
			ids = append(ids, id)
		}
		value = ids
	}
	f.Put(path+"."+key, kind, value)
	return nil
}

// An arbitrary JSON array has no declared item structure.
func (f Frame) putLoopFields(items Binding, item any) error {
	if items.Ref == "" {
		return nil
	}
	row, _ := item.(map[string]any)
	for path, col := range f {
		if key, ok := strings.CutPrefix(path, items.Ref+"[]."); ok && col.Inaccessible {
			if err := f.putColumn("loop.item", key, col.Kind, row); err != nil {
				return err
			}
		}
	}
	return nil
}

func (n Node) PutRecord(c *metadata.Catalog, f Frame, id string, row records.Row) error {
	columns := n.readKinds(c)
	if columns == nil {
		return records.ErrInvalid
	}
	data, err := n.projectedRow(c, row)
	if err != nil {
		return err
	}
	for key, kind := range columns {
		if err := f.putColumn(id, key, kind, data); err != nil {
			return err
		}
	}
	return nil
}

func (n Node) PutPage(c *metadata.Catalog, f Frame, id string, page records.QueryPage) error {
	if page.Total == nil || n.declareRead(c, f, id) != "" {
		return records.ErrInvalid
	}
	ids, items := make([]any, len(page.Items)), make([]any, len(page.Items))
	for i, row := range page.Items {
		data, err := n.projectedRow(c, row)
		if err != nil {
			return err
		}
		ids[i], items[i] = row.ID, data
	}
	f.Put(id+".items", "json[]", items)
	f.Put(id+".ids", "uuid[]", ids)
	f.Put(id+".count", "integer", int64(len(items)))
	f.Put(id+".total", "integer", *page.Total)
	return nil
}
