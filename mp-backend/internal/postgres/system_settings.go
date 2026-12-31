package postgres

import (
	"crypto/sha256"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/transfer"
)

// Resolve the same logical owner for comparison and retention. Never include
// private row contents (credentials, settings or file metadata) in the tree.
type systemSetting struct {
	object, record, key string
}

func (s systemSetting) path() string {
	prefix := ""
	if s.record != "" {
		prefix = systemRecordPath(s.object, s.record)
	} else if s.object != "" {
		prefix = "/objects/" + s.object
	}
	if field, ok := strings.CutPrefix(s.key, "field:"); ok {
		return prefix + "/fields/" + field
	}
	return prefix + "/settings/" + s.key
}

func (s systemSetting) difference() transfer.Difference {
	node := transfer.Difference{Path: s.path(), Label: s.key, Kind: "setting"}
	if field, ok := strings.CutPrefix(s.key, "field:"); ok {
		node.Label, node.Kind = field, "field"
	}
	if s.record != "" {
		node = transfer.Difference{Path: systemRecordPath(s.object, s.record), Label: s.record, Kind: "record", Children: []transfer.Difference{node}}
		if s.object == "Role" {
			node.Kind = "role"
			return node
		}
	}
	if s.object != "" {
		node = transfer.Difference{Path: "/objects/" + s.object, Label: s.object, Kind: "object", Children: []transfer.Difference{node}}
	}
	return node
}

type systemOwners map[string]systemRow

func (owners systemOwners) setting(name string, row systemRow) systemSetting {
	object := row.text("object_key")
	perRecord := func(field, key string) systemSetting {
		id := row.text(field)
		if object == "" {
			object = owners[id].text("object_key")
		}
		if object == "" {
			return systemSetting{key: key}
		}
		return systemSetting{object, id, key}
	}
	switch name {
	case preferenceStore:
		if strings.HasPrefix(row.text("section"), "live.") {
			return systemSetting{}
		}
		return perRecord("user_id", row.text("section"))
	case savedViews, viewPreferences:
		return systemSetting{object: object, key: "views"}
	case layouts:
		return systemSetting{object: object, key: "layouts"}
	case recordComments, commentChanges, commentUploads, recordInbox:
		return perRecord("record_id", "comments")
	case recordUploads:
		key := row.text("field_key")
		if key == storage.CommentField {
			key = "comments"
		} else if key != storage.AvatarField {
			key = "field:" + key
		}
		return perRecord("bound_to", key)
	case administrators, accountCredentials, recordKeys:
		return perRecord("user_id", "account")
	case recordFavorites:
		return perRecord("record_id", "favorites")
	case taskContexts:
		return perRecord("task_id", "contexts")
	case taskColumnRules:
		return perRecord("stage_id", "rules")
	case taskState:
		return perRecord("id", "schedule")
	case taskDigests:
		return perRecord("recipient", "digests")
	case personalChanges:
		return perRecord("recipient_id", "notifications")
	case boardPositions:
		return perRecord("record_id", "position")
	case pipelineVisits, recordChanges:
		return perRecord("record_id", "history")
	case recordNumbers:
		return perRecord("record_id", "numbers")
	case boardVersions:
		return systemSetting{object: object, key: "board"}
	case numberCounters, returnedNumbers:
		return systemSetting{object: object, key: "numbers"}
	case outgoingRules, outgoingVersions, outgoingLaunches:
		return systemSetting{key: "outgoing"}
	case workflowDrafts, workflowVersions, workflowRuns, workflowActions, workflowHistory:
		return systemSetting{key: "workflows"}
	case jobNamespace + ".jobs":
		if row.text("state") == "queued" {
			if row.text("kind") == TaskJobKind {
				var ticket taskTicket
				if json.Unmarshal(row["payload"], &ticket) == nil {
					return systemSetting{"Task", ticket.ID, "schedule"}
				}
			}
			return systemSetting{key: "workflows"}
		}
		return systemSetting{key: "jobs"}
	case jobNamespace + ".results", jobNamespace + ".schedules":
		return systemSetting{key: "jobs"}
	case lifecycle, transferHistory:
		// Lifecycle belongs to the primary row. The operation journal gets
		// a new receipt on every import, including an identical replay.
		return systemSetting{}
	default:
		return systemSetting{object: object, key: strings.TrimPrefix(name, recordNamespace+".")}
	}
}

// Rows are read in PostgreSQL JSON order, which can change when a secret
// is rewrapped. Compare membership instead of positions within a table.
func systemRowKey(name string, row systemRow) [32]byte {
	switch name {
	case webhookSubscriptions, outgoingRules, outgoingVersions:
		row = maps.Clone(row)
		delete(row, "sealed")
	}
	raw, _ := json.Marshal(row)
	return sha256.Sum256(raw)
}

func systemSettings(local, incoming systemSnapshot, out *transfer.NativeReview) {
	owners := systemOwners(rowsByID(local.Tables[systemIdentityTable]))
	for _, name := range systemPrivateTables {
		if name == lifecycle || name == transferHistory || len(local.Tables[name]) == 0 {
			continue
		}
		found := map[[32]byte]bool{}
		for _, row := range incoming.Tables[name] {
			found[systemRowKey(name, row)] = true
		}
		seen := map[systemSetting]bool{}
		for _, row := range local.Tables[name] {
			if found[systemRowKey(name, row)] {
				continue
			}
			key := owners.setting(name, row)
			if key.key == "" || seen[key] {
				continue
			}
			seen[key] = true
			appendSystemDifference(&out.Differences, key.difference())
			if key.record != "" && !slices.Contains(out.Losses.Records[key.object], key.record) {
				out.Losses.Records[key.object] = append(out.Losses.Records[key.object], key.record)
			}
		}
	}
}
