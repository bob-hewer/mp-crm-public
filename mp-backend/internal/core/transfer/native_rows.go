package transfer

import (
	"context"
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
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

// Only a whole-system package carries verified bytes and a binding for
// each receipt. A portable package cannot transfer installation-local IDs.
func localDocument(kind string, value any) bool {
	if kind != "rich_text" || value == nil {
		return false
	}
	doc, err := document.Parse(value)
	return err != nil || len(doc.FileIDs()) != 0
}

func portableRow(c *metadata.Catalog, p access.Principal, object string, row records.Row) (records.Node, error) {
	for attr, value := range row.Values {
		key, ok := c.RecordInputField(object, attr)
		if !ok || !portableField(c, p, object, key) {
			continue
		}
		_, ft, _ := c.RecordField(object, key)
		if localDocument(ft.Component, value) {
			return records.Node{}, &records.FieldError{Object: object, ID: row.ID, Field: key, Path: "/values", Code: "invalid_package_value"}
		}
	}
	return selectedRow(c, p, object, row)
}

func selectedRow(c *metadata.Catalog, p access.Principal, object string, row records.Row) (records.Node, error) {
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
	roleIDs := c.RoleIdentities()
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
			if localDocument(ft.Component, n.Values[attr]) {
				return nil, nil, &records.FieldError{Object: n.Object, ID: n.ID, Field: key, Path: "/values", Code: "invalid_package_value"}
			}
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
				} else if role, packaged := in.Package.Roles[id]; ref.Object == "Role" && packaged {
					decision := in.Roles[id]
					switch decision.Action {
					case "create":
						roleKey := decision.Key
						if roleKey == "" {
							roleKey = role.Key
						}
						ref.ID = roleIDs[roleKey]
					case "merge":
						ref.ID = decision.Target
						if !reuse {
							external[ref.ID] = ref.Object
						}
					default:
						if !reuse {
							out.Conflicts = append(out.Conflicts, Conflict{n.Object, "/records/" + n.ID + "/fields/" + key, "missing_reference"})
						}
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

// Equal UUIDs identify the same record. Keep the full match receipt for the
// commit fence, but send only genuinely changed inputs to the graph writer.
func (in NativeImport) reconcileRows(ctx context.Context, p access.Principal, repo NativeRepository, c *metadata.Catalog, check *records.ImportCheck, planned map[string]imported, out *NativeReview) (map[string]bool, error) {
	resolved := map[string]bool{}
	if in.Choices == nil {
		return resolved, nil
	}
	ids := map[string][]string{}
	for _, node := range check.Rows {
		if in.Decisions[node.ID] != "" {
			continue
		}
		for _, match := range check.Matches[node.ID] {
			if match.ID == node.ID && match.Version > 0 && match.Unique && len(match.Fields) == 0 {
				ids[node.Object] = append(ids[node.Object], node.ID)
				resolved[node.ID] = true
				break
			}
		}
	}
	if len(ids) == 0 {
		return resolved, nil
	}
	existing, err := repo.ExportSelection(ctx, p, out.Revision, ids)
	if err != nil {
		return nil, err
	}
	for _, object := range slices.Sorted(maps.Keys(ids)) {
		if len(existing[object]) != len(ids[object]) {
			return nil, records.ErrConflict
		}
		for _, row := range existing[object] {
			// Compare only submitted values. A local document with a bound
			// file does not prevent importing unrelated fields of this record.
			prior, err := selectedRow(c, p, object, row)
			if err != nil {
				return nil, err
			}
			next := planned[row.ID]
			if next.node.Object != object || row.Version <= 0 {
				return nil, records.ErrConflict
			}
			root := Difference{Path: "/objects/" + object + "/records/" + row.ID, Kind: "record", Label: row.ID}
			values := map[string]any{}
			seen := map[string]bool{}
			for _, attr := range slices.Sorted(maps.Keys(next.node.Values)) {
				value := next.node.Values[attr]
				if sameSetting(value, prior.Values[attr]) {
					continue
				}
				field, ok := c.RecordInputField(object, attr)
				if !ok {
					return nil, records.ErrInvalid
				}
				path := root.Path + "/fields/" + field
				if !seen[field] {
					root.Children = append(root.Children, Difference{Path: path, Label: field, Kind: "field"})
					seen[field] = true
				}
				if !in.Choices.Keep(path) {
					values[attr] = value
				}
			}
			if len(root.Children) > 0 {
				out.addObjectDifference(object, root)
			}
			if len(values) == 0 {
				delete(planned, row.ID)
				continue
			}
			if out.Losses == nil {
				out.Losses = &Losses{Objects: []string{}, Fields: []string{}, Records: map[string][]string{}}
			}
			out.Losses.Records[object] = append(out.Losses.Records[object], row.ID)
			next.node.Version = row.Version
			next.node.Values = values
			planned[row.ID] = next
		}
	}
	return resolved, nil
}
