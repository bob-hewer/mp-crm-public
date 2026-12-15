package transfer

import (
	"bytes"
	"encoding/json"
	"io"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

type imported struct {
	node  records.Node
	links []records.Ref
}

// Resolve target types from the candidate even if an entity and its target
// arrive in reverse order. References to unselected rows need a live check.
func (a *Archive) rows(c *metadata.Catalog, selected map[string][]byte, replacements map[string]string) ([][]records.Node, []records.Ref, error) {
	rows := map[string]imported{}
	used := map[string]bool{}
	for _, key := range slices.Sorted(maps.Keys(selected)) {
		object, ok := strings.CutPrefix(key, "records:")
		if !ok {
			continue
		}
		if !c.HasRecordObject(object) {
			return nil, nil, metadata.ErrInvalidChange
		}
		plan, err := planValues(c, object, a.sections["entity:"+object])
		if err != nil {
			return nil, nil, err
		}
		stream := json.NewDecoder(bytes.NewReader(selected[key]))
		if token, err := stream.Token(); err != nil || token != json.Delim('{') {
			return nil, nil, records.ErrInvalid
		}
		for stream.More() {
			tok, err := stream.Token()
			id, _ := tok.(string)
			if err != nil || !records.ValidID(id) || rows[id].node.ID != "" || replacements[id] != "" {
				return nil, nil, records.ErrInvalid
			}
			var raw json.RawMessage
			if stream.Decode(&raw) != nil {
				return nil, nil, records.ErrInvalid
			}
			item, err := jsonutil.ParseObject(raw)
			if err != nil {
				return nil, nil, records.ErrInvalid
			}
			a.tags.removeBindings(object, item)
			row, err := plan.row(c, object, id, item, replacements, used)
			if err != nil {
				return nil, nil, err
			}
			rows[id] = row
		}
		if token, err := stream.Token(); err != nil || token != json.Delim('}') {
			return nil, nil, records.ErrInvalid
		}
		if _, err := stream.Token(); err != io.EOF {
			return nil, nil, records.ErrInvalid
		}
	}
	if len(used) != len(replacements) {
		return nil, nil, records.ErrInvalid
	}
	external := map[string]records.Ref{}
	for _, row := range rows {
		for _, ref := range row.links {
			if target, ok := rows[ref.ID]; ok {
				if target.node.Object != ref.Object {
					return nil, nil, records.ErrInvalid
				}
			} else if prev, found := external[ref.ID]; found && prev != ref {
				return nil, nil, records.ErrInvalid
			} else {
				external[ref.ID] = ref
			}
		}
	}
	pages, err := orderRows(rows)
	return pages, slices.Collect(maps.Values(external)), err
}

func (plan valuePlan) row(c *metadata.Catalog, object, id string, item map[string]any, replacements map[string]string, used map[string]bool) (imported, error) {
	var row imported
	identity, _ := item["identity"].(map[string]any)
	values, _ := item["values"].(map[string]any)
	links, _ := item["relations"].(map[string]any)
	if len(item) != 3 || identity["id"] != id || values["record_id"] != id || identity["deleted_at"] != nil || links == nil {
		return row, records.ErrInvalid
	}
	delete(values, "record_id")
	converted, err := plan.convertValues(values)
	if err != nil {
		return row, err
	}
	graph, err := records.CommandGraph(c, records.Node{Object: object, ID: id, Values: converted}, nil)
	if err != nil {
		return row, err
	}
	for _, alias := range slices.Sorted(maps.Keys(links)) {
		edges, ok := links[alias].([]any)
		key := alias
		if plan.relations != nil {
			key = plan.relations[alias]
		}
		targets := c.RelationTargets(object, key)
		_, field, exists := c.RecordField(object, key)
		if !ok || !exists || len(targets) == 0 {
			return row, records.ErrInvalid
		}
		polymorphic := field.Relation == "parent" || field.Relation == "parents"
		var members []records.Ref
		for _, edge := range edges {
			fields, _ := edge.(map[string]any)
			target, _ := fields["target_id"].(string)
			if fields["source_id"] != id || !records.ValidID(target) {
				return row, records.ErrInvalid
			}
			var typ string
			if !polymorphic && len(fields) == 2 && len(targets) == 1 {
				typ = targets[0]
			} else if polymorphic && len(fields) == 3 {
				typ, _ = fields["target_object_id"].(string)
			}
			if typ == "" {
				return row, records.ErrInvalid
			}
			if mapped := replacements[target]; mapped != "" {
				used[target] = true
				target = mapped
			}
			members = append(members, records.Ref{Object: typ, ID: target})
		}
		if err := graph.SetLinks(graph.Root().Ref(), key, members...); err != nil {
			return row, err
		}
		row.links = append(row.links, members...)
	}
	row.node = records.Node{Object: object, ID: id, Values: graph.Root().Assignments()}
	return row, nil
}
