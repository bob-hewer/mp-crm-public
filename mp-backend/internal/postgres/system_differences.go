package postgres

import (
	"bytes"
	"encoding/json"
	"maps"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

func rowsByID(rows []systemRow) map[string]systemRow {
	byID := make(map[string]systemRow, len(rows))
	for _, row := range rows {
		byID[row.text("id")] = row
	}
	return byID
}

func sameSystemRecord(id string, old, next systemRow) bool {
	if next == nil {
		return false
	}
	for key, value := range old {
		if (id == metadata.GeneralRoleID || id == iam.SystemUserID) && (key == "a_created_at" || key == "a_updated_at") {
			continue
		}
		if string(value) == "null" && next[key] == nil {
			continue
		}
		if !bytes.Equal(value, next[key]) {
			return false
		}
	}
	return true
}

func archiveChoice(object string) systemSetting {
	return systemSetting{object: object, key: "archives"}
}

func retiredChoice(target metadata.PurgeTarget) transfer.Difference {
	root := transfer.Difference{Path: "/objects/" + target.Object, Label: target.Object, Kind: "object"}
	if target.Field == "" {
		return root
	}
	return transfer.Difference{Path: root.Path + "/fields/" + target.Field, Label: target.Field, Kind: "field"}
}

func systemDifferences(active, next *metadata.Catalog, local, incoming systemSnapshot, out *transfer.NativeReview) {
	before, after := active.Definitions(), next.Definitions()
	life := rowsByID(incoming.Tables[lifecycle])
	oldLife := rowsByID(local.Tables[lifecycle])
	for _, object := range sortedKeys(before.Objects) {
		root := transfer.Difference{Path: "/objects/" + object, Label: object, Kind: "object"}
		previous := before.Objects[object]
		current, exists := after.Objects[object]
		if !exists {
			out.Losses.Objects = append(out.Losses.Objects, object)
		}
		for _, key := range sortedKeys(previous.Fields) {
			old := previous.Fields[key]
			now, present := current.Fields[key]
			if !present || old.Type != now.Type {
				out.Losses.Fields = append(out.Losses.Fields, object+"."+key)
				root.Children = append(root.Children, transfer.Difference{Path: root.Path + "/fields/" + key, Label: key, Kind: "field"})
			}
		}
		columns := fieldColumns(active, object)
		oldRows := rowsByID(local.Tables[systemObject(object)])
		newRows := rowsByID(incoming.Tables[systemObject(object)])
		for _, id := range sortedKeys(oldRows) {
			row := oldRows[id]
			if sameSystemRecord(id, row, newRows[id]) && maps.EqualFunc(oldLife[id], life[id], func(a, b json.RawMessage) bool { return bytes.Equal(a, b) }) {
				continue
			}
			out.Losses.Records[object] = append(out.Losses.Records[object], id)
			label := row.text(schema.AttributeColumn("name"))
			if label == "" {
				label = id
			}
			diff := transfer.Difference{Path: root.Path + "/records/" + id, Label: label, Kind: "record"}
			if newRows[id] != nil && object != "Role" && object != "User" {
				seen := map[string]bool{}
				for _, col := range sortedKeys(columns) {
					field := columns[col]
					if field == "" || seen[field] || bytes.Equal(row[col], newRows[id][col]) {
						continue
					}
					seen[field] = true
					diff.Children = append(diff.Children, transfer.Difference{Path: diff.Path + "/fields/" + field, Label: field, Kind: "field"})
				}
			}
			if object == "Role" {
				diff.Path, diff.Kind = "/roles/"+id, "role"
				out.Differences = append(out.Differences, diff)
			} else {
				root.Children = append(root.Children, diff)
			}
		}
		if len(root.Children) > 0 || !exists {
			out.Differences = append(out.Differences, root)
		}
	}
	reserved := map[metadata.PurgeTarget]bool{}
	for _, target := range incoming.Retired {
		reserved[target] = true
	}
	for _, target := range local.Retired {
		if reserved[target] {
			continue
		}
		node := retiredChoice(target)
		if target.Field == "" {
			out.Losses.Objects = append(out.Losses.Objects, target.Object)
		} else {
			out.Losses.Fields = append(out.Losses.Fields, target.Object+"."+target.Field)
			root := retiredChoice(metadata.PurgeTarget{Object: target.Object})
			root.Children = []transfer.Difference{node}
			node = root
		}
		appendSystemDifference(&out.Differences, node)
	}
	for _, object := range sortedKeys(local.Archives) {
		for name, kind := range local.Archives[object] {
			if incoming.Archives[object][name] != kind {
				appendSystemDifference(&out.Differences, archiveChoice(object).difference())
				break
			}
		}
	}
}
