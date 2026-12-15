package transfer

import (
	"encoding/json"
	"strings"

	"github.com/gofrs/uuid/v5"

	"mpcrm/internal/core/records"
)

type oldTaskType struct {
	ID, Name      string
	IsMilestone   bool
	ResourceModes map[string]string
}

type oldTaskBoard struct {
	ID         string
	List       string `json:"list_id"`
	Definition struct {
		ID, Name                        string
		WipLimit                        *int
		AllowedTypeIDs, AutoResourceIDs []string
		Stages                          []struct{ ID, Role string }
	}
}

// Presentation is converted before the task records. Both passes must
// resolve an old stage UUID in the context of its own board.
func readTaskBoard(row any) (oldTaskBoard, map[string]string, bool) {
	var src oldTaskBoard
	if json.Unmarshal(entityJSON(row), &src) != nil || !records.ValidID(src.ID) || src.Definition.ID != src.ID ||
		src.List == "" || src.Definition.Name == "" {
		return src, nil, false
	}
	roles := map[string]string{"start": "open", "normal": "in_progress", "success": "completed", "failure": "cancelled"}
	stages := map[string]string{}
	for _, stage := range src.Definition.Stages {
		status := roles[stage.Role]
		if !records.ValidID(stage.ID) || stages[stage.ID] != "" || status == "" {
			return src, nil, false
		}
		stages[stage.ID] = status
	}
	return src, stages, true
}

func backlogStatus(values map[string]any) string {
	if values["completed"] == true {
		return "completed"
	}
	return "open"
}

func taskCatalogueRow(id, name string) map[string]any {
	return map[string]any{
		"identity":  map[string]any{"id": id, "version": 1},
		"values":    map[string]any{"record_id": id, "name": name},
		"relations": map[string]any{},
	}
}

func taskLink(row any, field string, ids ...string) error {
	links := property(row, "relations")
	if links == nil || links[field] != nil {
		return SectionError("legacy_setting")
	}
	seen := map[string]bool{}
	edges := []any{}
	for _, id := range ids {
		if !records.ValidID(id) || seen[id] {
			return SectionError("legacy_setting")
		}
		seen[id] = true
		edges = append(edges, map[string]any{"source_id": property(row, "identity")["id"], "target_id": id})
	}
	if len(edges) > 0 {
		links[field] = edges
	}
	return nil
}

// Go can restrict a list or a type to one board. A multi-board owner or a
// previously unassigned task must not acquire an arbitrary restriction.
func bindBoard(owners map[string]string, key, board string) {
	if old, ok := owners[key]; ok && old != board {
		owners[key] = ""
	} else {
		owners[key] = board
	}
}

func taskTypeID(key string) string {
	return uuid.NewV5(uuid.NamespaceURL, "mpcrm/task-type/"+key).String()
}

// TaskHistoryTarget resolves identifiers against the same catalogue used for
// the imported rows. A missing or ambiguous historical key has no target.
func (p *RestorePlan) TaskHistoryTarget(field, value string) string {
	return p.taskHistory[field][value]
}

// PrepareTaskSettings promotes the v1 catalogue into ordinary managed records.
// The caller loads the generated rows with the same checks as the other records.
func PrepareTaskSettings(plan *RestorePlan) error {
	bad := SectionError("legacy_setting")
	settings, err := sectionRows(plan.Sections, "settings")
	if err != nil {
		return bad
	}
	tasks, err := sectionRows(plan.Sections, "records:Task")
	if err != nil {
		return bad
	}
	lists, err := sectionRows(plan.Sections, "records:TaskList")
	if err != nil {
		return bad
	}
	stages := map[string]map[string]string{}
	plan.taskHistory = map[string]map[string]string{"boardId": {}, "typeId": {}, "stageId": {}}
	boards := map[string]any{}
	listBoard, typeBoard := map[string]string{}, map[string]string{}
	types := map[string]oldTaskType{}
	catalog := false
	for key, row := range settings {
		table, _, _ := strings.Cut(key, "/")
		switch table {
		case "mp_task_type_catalog":
			var src struct{ Types []oldTaskType }
			if catalog || json.Unmarshal(entityJSON(row), &src) != nil || src.Types == nil {
				return bad
			}
			catalog = true
			for _, typ := range src.Types {
				if typ.ID == "" || typ.Name == "" || types[typ.ID].ID != "" {
					return bad
				}
				types[typ.ID] = typ
				for kind, mode := range typ.ResourceModes {
					if kind == "person" {
						if mode != "none" && mode != "wip" && mode != "booking" {
							return bad
						}
						continue
					}
					if mode != "none" {
						plan.Warn("legacy_task_settings")
					}
				}
			}
		case "mp_task_board_list":
			// A nonempty resource selection enabled the list as a booking
			// source, even with its own flag unset. It was not a requirement
			// to allocate every selected resource on every reservation.
			settings, _ := row.(map[string]any)
			if owner := stringValue(settings, "record_owner"); owner != "" && owner == stringValue(settings, "list_id") {
				resources, _ := settings["resource_ids"].([]any)
				if values := property(lists[owner], "values"); len(resources) > 0 && values != nil {
					values["bookingEnabled"] = true
				}
			}
			// The old owner could be a CRM object and carry automation, independent
			// of a record list. The Go board is a record with its own WIP limit.
			plan.Warn("legacy_task_settings")
		case "mp_task_board":
			src, statuses, ok := readTaskBoard(row)
			if !ok || boards[src.ID] != nil {
				return bad
			}
			dst := taskCatalogueRow(src.ID, src.Definition.Name)
			boards[src.ID] = dst
			plan.taskHistory["boardId"][src.ID] = src.ID
			if src.Definition.WipLimit != nil {
				property(dst, "values")["wipLimit"] = *src.Definition.WipLimit
			}
			if err := taskLink(dst, "resources", src.Definition.AutoResourceIDs...); err != nil {
				return err
			}
			bindBoard(listBoard, src.List, src.ID)
			for _, typ := range src.Definition.AllowedTypeIDs {
				bindBoard(typeBoard, typ, src.ID)
			}
			stages[src.ID] = statuses
			for stage, status := range statuses {
				bindBoard(plan.taskHistory["stageId"], stage, status)
			}
			// Stage roles survive; arbitrary transitions and automatic allocation
			// do not exist on the new TaskBoard contract.
			plan.WarnAt("legacy_task_settings", WarningLocation{Object: "Task", Section: "kanban", Setting: "stages"})
		}
	}
	for _, row := range tasks {
		values := property(row, "values")
		if values == nil {
			return bad
		}
		board, stage, typ := stringValue(values, "boardId"), stringValue(values, "stageId"), stringValue(values, "typeId")
		if board != "" || stage != "" {
			if stages[board][stage] == "" {
				return bad
			}
			if err := taskLink(row, "board", board); err != nil {
				return err
			}
			values["status"] = stages[board][stage]
		}
		if typ != "" {
			bindBoard(typeBoard, typ, board)
			if err := taskLink(row, "taskType", taskTypeID(typ)); err != nil {
				return err
			}
			if types[typ].IsMilestone || (!catalog && typ == "milestone") {
				values["milestone"] = true
			}
		}
		edges, _ := property(row, "relations")["lists"].([]any)
		for _, edge := range edges {
			link, _ := edge.(map[string]any)
			list := stringValue(link, "target_id")
			if listBoard[list] != board {
				listBoard[list] = ""
			}
		}
		delete(values, "boardId")
		delete(values, "stageId")
		delete(values, "typeId")
	}
	for id, board := range listBoard {
		if board != "" && lists[id] != nil {
			if err := taskLink(lists[id], "board", board); err != nil {
				return err
			}
		}
	}
	// The singleton was optional until the first catalogue customization.
	// Use the v1 built-ins only for keys actually referenced by this backup.
	if !catalog {
		defaults := map[string]string{"task": "Задача", "event": "Событие", "meeting": "Встреча", "call": "Звонок", "milestone": "Веха"}
		for key := range typeBoard {
			if defaults[key] == "" {
				return bad
			}
			mode := "booking"
			switch key {
			case "task":
				mode = "wip"
			case "milestone":
				mode = "none"
			}
			types[key] = oldTaskType{ID: key, Name: defaults[key], ResourceModes: map[string]string{"person": mode}}
		}
	}
	for key := range typeBoard {
		if types[key].ID == "" {
			return bad
		}
	}
	typeRows := map[string]any{}
	for key, typ := range types {
		id := taskTypeID(key)
		plan.taskHistory["typeId"][key] = id
		row := taskCatalogueRow(id, typ.Name)
		mode := typ.ResourceModes["person"]
		if mode == "" {
			mode = "none"
		}
		property(row, "values")["personMode"] = mode
		if board := typeBoard[key]; board != "" {
			if err := taskLink(row, "board", board); err != nil {
				return err
			}
		}
		typeRows[id] = row
	}
	for key, rows := range map[string]map[string]any{"records:TaskBoard": boards, "records:TaskType": typeRows} {
		if len(rows) > 0 {
			if plan.Sections[key] != nil {
				return bad
			}
			plan.Sections[key] = entityJSON(rows)
		}
	}
	if err := plan.prepareTaskCollaboration(tasks); err != nil {
		return err
	}
	if len(tasks) > 0 {
		plan.Sections["records:Task"] = entityJSON(tasks)
	}
	if len(lists) > 0 {
		plan.Sections["records:TaskList"] = entityJSON(lists)
	}
	return nil
}
