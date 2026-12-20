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

// TaskOutcomeStatus maps the server-owned v1 enum. A failed CRM root
// also had completed=true. Its outcome is more precise than that flag.
func TaskOutcomeStatus(outcome string) string {
	switch outcome {
	case "open":
		return "open"
	case "success":
		return "completed"
	case "failure":
		return "cancelled"
	}
	return ""
}

// On boards an unfinished task could be at the start or already in progress.
// Expand that choice for saved filters and visible columns alike.
func taskOutcomeOptions(values []any) ([]any, bool) {
	options := make([]any, 0, len(values))
	for _, value := range values {
		outcome, _ := value.(string)
		status := TaskOutcomeStatus(outcome)
		if status == "" {
			return nil, false
		}
		options = append(options, status)
		if status == "open" {
			options = append(options, "in_progress")
		}
	}
	return options, true
}

func backlogStatus(values map[string]any) string {
	if status := TaskOutcomeStatus(stringValue(values, "taskOutcome")); status != "" {
		return status
	}
	if values["workflowStatus"] == "cancelled" {
		return "cancelled"
	}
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

// V1 wrote a board-list row even when every option was at its default.
// The CRM switch is handled by bookingSources before metadata publication.
// Report only options that still need attention after restoring the source.
func (p *RestorePlan) prepareBoardList(raw any, lists map[string]any) {
	row, _ := raw.(map[string]any)
	object := stringValue(row, "crm_owner")
	isList := object == ""
	if isList {
		object = "TaskList"
	}
	warn := func(setting string) {
		p.WarnAt("legacy_task_settings", WarningLocation{Object: object, Section: "task", Setting: setting})
	}
	if !entityKeys(row, "list_id", "record_owner", "crm_owner", "revision", "allowed_type_ids", "resource_ids",
		"default_child_type_id", "auto_schedule_parents", "crm_options") {
		warn("mp_task_board_list")
	}
	resources, ok := row["resource_ids"].([]any)
	if isList {
		list := stringValue(row, "record_owner")
		values := property(lists[list], "values")
		if list == "" || list != stringValue(row, "list_id") || values == nil {
			warn("list_id")
		} else if len(resources) > 0 {
			values["bookingEnabled"] = true
		}
	} else if p.Sections["entity:"+object] == nil {
		warn("list_id")
	}
	// The selection made a list a booking source. It also constrained
	// board configuration, but never required every resource at once.
	if len(resources) > 0 || !ok && row["resource_ids"] != nil {
		warn("resource_ids")
	}
	if row["allowed_type_ids"] != nil {
		warn("allowed_type_ids")
	}
	if row["default_child_type_id"] != nil {
		warn("default_child_type_id")
	}
	if value := row["auto_schedule_parents"]; value != nil && value != false {
		warn("auto_schedule_parents")
	}
	if row["crm_options"] != nil {
		options := property(row, "crm_options")
		if isList || !entityKeys(options, "subtaskDepth", "manualBooking") {
			warn("crm_options")
		}
		if depth := options["subtaskDepth"]; depth != nil && depth != json.Number("4") {
			warn("crm_options.subtaskDepth")
		}
		if _, ok := options["manualBooking"].(bool); !ok && options["manualBooking"] != nil {
			p.WarnAt("legacy_object_booking", WarningLocation{Object: object, Section: "task", Setting: "crm_options.manualBooking"})
		}
	}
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
	// Board and owner rows may arrive in either order. The v1 list key
	// names a TaskList UUID or the CRM object validated by bookingSources.
	crmOwners := map[string]string{}
	for key, raw := range settings {
		if !strings.HasPrefix(key, "mp_task_board_list/") {
			continue
		}
		row, _ := raw.(map[string]any)
		owner := stringValue(row, "crm_owner")
		if owner != "" && plan.Sections["entity:"+owner] != nil && !factoryObject(owner) {
			crmOwners[stringValue(row, "list_id")] = DestinationObject(owner)
		}
	}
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
			plan.prepareBoardList(row, lists)
		case "mp_task_board":
			src, statuses, ok := readTaskBoard(row)
			if !ok || boards[src.ID] != nil {
				return bad
			}
			dst := taskCatalogueRow(src.ID, src.Definition.Name)
			boards[src.ID] = dst
			plan.taskHistory["boardId"][src.ID] = src.ID
			if lists[src.List] != nil {
				if err := taskLink(dst, "list", src.List); err != nil {
					return err
				}
			} else if object := crmOwners[src.List]; object != "" {
				property(dst, "values")["crmObject"] = object
			}
			if src.Definition.WipLimit != nil {
				property(dst, "values")["wipLimit"] = *src.Definition.WipLimit
			}
			if len(src.Definition.AutoResourceIDs) > 0 {
				property(dst, "values")["autoBooking"] = true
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
			// Stage roles survive, but arbitrary transitions need review.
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
