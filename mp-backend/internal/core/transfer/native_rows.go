package transfer

import (
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Keep the owning endpoint once. A reverse collection would replace unrelated
// memberships on an existing row when a duplicate was resolved by reuse.
func portableField(c *metadata.Catalog, p access.Principal, object, key string) bool {
	f, _, ok := c.RecordField(object, key)
	if !ok || key == c.TagField(object) || f.IsCredential() || f.Type == "attachments" || f.Type == "image" || !records.WritableField(c, p, object, key, true) {
		return false
	}
	b, relation := c.RelationBinding(object, key)
	return !relation || !b.Reversed
}

func portableRow(c *metadata.Catalog, p access.Principal, object string, row records.Row) (records.Node, error) {
	var empty records.Node
	graph, err := records.NewGraph(c, object, records.Row{ID: row.ID})
	if err != nil {
		return empty, err
	}
	values := map[string]any{}
	linked := map[string]bool{}
	for attr, value := range row.Values {
		key, ok := c.RecordInputField(object, attr)
		if !ok || !portableField(c, p, object, key) {
			continue
		}
		_, ft, _ := c.RecordField(object, key)
		if ft.Relation == "" {
			values[attr] = value
			continue
		}
		if linked[key] {
			continue
		}
		linked[key] = true
		field, known, err := records.ReadFieldValue(c, object, key, row.Values)
		if err != nil {
			return empty, err
		}
		if !known {
			return empty, records.ErrForbidden
		}
		if err := graph.SetLinks(graph.Root().Ref(), key, field.References()...); err != nil {
			return empty, err
		}
	}
	maps.Copy(values, graph.Root().Assignments())
	return records.Node{ID: row.ID, Object: object, Values: values}, nil
}

func (in NativeImport) resolve(c *metadata.Catalog, rows []records.Node, out *NativeReview) (map[string]imported, []records.Ref, error) {
	selected := map[string]string{}
	for _, row := range rows {
		if !c.InstanceObject(row.Object) {
			return nil, nil, metadata.ErrChangeForbidden
		}
		selected[row.ID] = row.Object
	}
	for id, choice := range in.Decisions {
		if selected[id] == "" || choice != "create" && !records.ValidID(choice) {
			return nil, nil, &records.FieldError{Path: "/decisions", Code: "incompatible_mapping"}
		}
	}
	planned := map[string]imported{}
	external := map[string]string{}
	usedReplacements := map[string]bool{}
	for _, n := range rows {
		reuse := in.Decisions[n.ID] != "" && in.Decisions[n.ID] != "create"
		// Tag values belong to the installation. Keep the original package
		// unchanged for the confirmation digest.
		key := c.TagField(n.Object)
		if _, ok := n.Values[key]; key != "" && ok {
			n.Values = maps.Clone(n.Values)
			delete(n.Values, key)
		}
		graph, err := records.CommandGraph(c, n, nil)
		if err != nil {
			return nil, nil, err
		}
		row := imported{node: n}
		links := map[string]bool{}
		for attr := range n.Values {
			key, ok := c.RecordInputField(n.Object, attr)
			if !ok || !portableField(c, access.Principal{}, n.Object, key) {
				return nil, nil, &records.FieldError{Object: n.Object, ID: n.ID, Path: "/values", Code: "invalid_package_value"}
			}
			_, ft, _ := c.RecordField(n.Object, key)
			if ft.Relation != "" {
				links[key] = true
			}
		}
		for _, key := range slices.Sorted(maps.Keys(links)) {
			refs, _, err := graph.AssignedLinks(graph.Root().Ref(), key)
			if err != nil {
				return nil, nil, err
			}
			mapped := []records.Ref{}
			seen := map[records.Ref]bool{}
			for _, ref := range refs {
				id := ref.ID
				if object, ok := selected[id]; ok {
					if object != ref.Object {
						return nil, nil, &records.FieldError{Object: n.Object, ID: n.ID, Field: key, Code: "incompatible_mapping"}
					}
					if choice := in.Decisions[id]; choice != "" && choice != "create" {
						ref.ID = choice
					}
				} else {
					if to, ok := in.Replacements[id]; ok {
						if !records.ValidID(to) || selected[to] != "" {
							return nil, nil, &records.FieldError{Object: n.Object, ID: n.ID, Field: key, Code: "incompatible_mapping"}
						}
						usedReplacements[id] = true
						ref.ID = to
					}
					// Matching still uses the remapped values of a reused row.
					// Its own outgoing links will never be written, however.
					if !reuse {
						if prior := out.External[id]; prior != "" && prior != ref.Object {
							return nil, nil, &records.FieldError{Object: n.Object, ID: n.ID, Field: key, Code: "incompatible_mapping"}
						}
						if prior := external[ref.ID]; prior != "" && prior != ref.Object {
							return nil, nil, &records.FieldError{Object: n.Object, ID: n.ID, Field: key, Code: "incompatible_mapping"}
						}
						out.External[id] = ref.Object
						external[ref.ID] = ref.Object
					}
				}
				if !seen[ref] {
					mapped = append(mapped, ref)
					seen[ref] = true
				}
			}
			if err = graph.SetLinks(graph.Root().Ref(), key, mapped...); err != nil {
				return nil, nil, err
			}
			row.links = append(row.links, mapped...)
		}
		row.node.Values = graph.Root().Assignments()
		planned[n.ID] = row
	}
	if len(usedReplacements) != len(in.Replacements) {
		return nil, nil, &records.FieldError{Path: "/replacements", Code: "incompatible_mapping"}
	}
	refs := []records.Ref{}
	for _, id := range slices.Sorted(maps.Keys(external)) {
		refs = append(refs, records.Ref{Object: external[id], ID: id})
	}
	return planned, refs, nil
}
