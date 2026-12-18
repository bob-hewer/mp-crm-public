package postgres

import (
	"cmp"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/utils/jsonutil"
)

// The legacy feed predates the Go journal. Import its typed values, never
// replay old commands, notifications, workflows or webhooks.
func (t *recordTx) restoreCollaboration(plan *transfer.RestorePlan) error {
	if err := t.restorePhoneSettings(plan); err != nil {
		return err
	}
	raw, exists := plan.Sections["collaboration"]
	if !exists {
		return nil
	}
	var rows map[string]json.RawMessage
	if json.Unmarshal(raw, &rows) != nil || rows == nil {
		return transfer.SectionError("legacy_collaboration")
	}
	comments := map[string]archivedComment{}
	events := []archivedEvent{}
	for key, data := range rows {
		table, _, ok := strings.Cut(key, "/")
		if !ok {
			return transfer.SectionError("legacy_collaboration")
		}
		switch table {
		case "mp_pipeline_history": // owned by the pipeline importer
		case "mp_board_booking_session", "mp_task_list_location", "mp_task_reminder", "mp_task_repeat_occurrence":
			// Converted before the record graph is decoded and timers are armed.
		case "mp_attachment": // validated with the fields and bound after comments
		case "mp_record_expression_revision", "mp_record_expression_state":
			plan.Warn("legacy_expression_cache")
		case "mp_record_comment":
			comment, err := parseArchivedComment(data, plan)
			if err != nil {
				return err
			}
			if _, duplicate := comments[comment.ID]; duplicate {
				return transfer.SectionError("legacy_collaboration")
			}
			comments[comment.ID] = comment
		case "mp_record_feed":
			event, err := t.parseArchivedEvent(data, plan)
			if err != nil {
				return err
			}
			if event.Action != "" {
				events = append(events, event)
			}
		case "mp_crm_task_root":
			if err := t.restoreTaskContext(data); err != nil {
				return err
			}
		default:
			plan.Warn("legacy_collaboration")
		}
	}
	if err := t.writeArchivedComments(comments); err != nil {
		return err
	}
	return t.writeArchivedEvents(events)
}

func (t *recordTx) restorePhoneSettings(plan *transfer.RestorePlan) error {
	raw, exists := plan.Sections["settings"]
	if !exists {
		return nil
	}
	var rows map[string]json.RawMessage
	if json.Unmarshal(raw, &rows) != nil || rows == nil {
		return transfer.SectionError("legacy_setting")
	}
	var values preferences.Values
	for key, data := range rows {
		table, _, _ := strings.Cut(key, "/")
		switch table {
		case "mp_field_retirement":
			// The old system's physical field cleanup decisions are not Go
			// metadata publications. Never restore a pending drop as a command.
			plan.Warn("legacy_setting")
		case "mp_phone_defaults":
			var old struct {
				Singleton int     `json:"singleton"`
				Country   *string `json:"default_country"`
				Format    string  `json:"display_format"`
			}
			if values != nil || json.Unmarshal(data, &old) != nil || old.Singleton != 1 {
				return transfer.SectionError("legacy_setting")
			}
			switch old.Format {
			case "national", "international", "compact", "spaced", "parentheses":
			default:
				return transfer.SectionError("legacy_setting")
			}
			values = preferences.Values{}
			values["displayFormat"], _ = json.Marshal(old.Format)
			if old.Country != nil {
				country := *old.Country
				if len(country) != 2 || strings.Trim(country, "ABCDEFGHIJKLMNOPQRSTUVWXYZ") != "" {
					return transfer.SectionError("legacy_setting")
				}
				values["defaultCountry"], _ = json.Marshal(country)
			}
		}
	}
	if values == nil {
		return nil
	}
	return t.mergePresentation(transfer.ImportedPreferences{Section: preferences.Workspace, Values: values})
}

func (t *recordTx) restoreTaskContext(data []byte) error {
	var root struct {
		Task   string `json:"task_id"`
		Object string `json:"object_key"`
		Record string `json:"record_id"`
	}
	if json.Unmarshal(data, &root) != nil || !records.ValidID(root.Task) || !records.ValidID(root.Record) {
		return transfer.SectionError("legacy_collaboration")
	}
	root.Object = transfer.DestinationObject(root.Object)
	if !t.cat.ObjectUse(root.Object).ManualRelationTarget || root.Object == "User" || root.Object == "Role" || root.Object == "Group" {
		return transfer.SectionError("legacy_collaboration")
	}
	tag, err := t.Exec(t.ctx, `INSERT INTO `+taskContexts+`(task_id,context_id,crm_root)
 SELECT t.id, c.id, true FROM `+accountIdentities+` t, `+accountIdentities+` c
 WHERE t.id=$1 AND t.object_key='Task' AND c.id=$2 AND c.object_key=$3
 ON CONFLICT (task_id,context_id) DO UPDATE SET crm_root=true`, root.Task, root.Record, root.Object)
	if err != nil {
		return recordError(err)
	}
	if tag.RowsAffected() != 1 {
		return transfer.SectionError("legacy_collaboration")
	}
	if _, _, ok := t.cat.RecordField("Task", "isCrmRoot"); ok {
		_, err = t.Exec(t.ctx, "UPDATE "+objectTable("Task")+" SET "+attr("isCrmRoot")+"=true WHERE id=$1", root.Task)
		return err
	}
	return nil
}

type archivedComment struct {
	ID       string    `json:"id"`
	Object   string    `json:"object_id"`
	Record   string    `json:"record_id"`
	Author   string    `json:"author_id"`
	Created  time.Time `json:"created_at"`
	Reply    *string   `json:"reply_to"`
	Mentions []string  `json:"mentions"`
	Text     string    `json:"body_text"`
}

func parseArchivedComment(data []byte, plan *transfer.RestorePlan) (archivedComment, error) {
	var raw struct {
		archivedComment
		Body        json.RawMessage `json:"body"`
		Attachments []string        `json:"attachments"`
	}
	if json.Unmarshal(data, &raw) != nil || !metadata.ValidObjectKey(raw.Object) || !records.ValidID(raw.Record) ||
		!records.ValidID(raw.Author) || raw.Created.IsZero() || raw.Reply != nil && !records.ValidID(*raw.Reply) {
		return archivedComment{}, transfer.SectionError("legacy_collaboration")
	}
	root, err := jsonutil.ParseObject(raw.Body)
	if err != nil {
		return archivedComment{}, transfer.SectionError("legacy_collaboration")
	}
	doc, err := document.Parse(map[string]any{"schemaVersion": document.Version, "doc": root})
	if err != nil {
		return archivedComment{}, transfer.SectionError("legacy_collaboration")
	}
	raw.Mentions = []string{}
	raw.Object = transfer.DestinationObject(raw.Object)
	// Go projects mentions against the viewer's live User permissions. Do
	// not persist the archive's embedded label or identifier in plain text.
	var visit func(*document.Node)
	visit = func(node *document.Node) {
		// Comments accept plain text. Retain the target of an authored
		// link even when only its caption was visible in the old editor.
		for _, mark := range node.Marks {
			plan.Warn("legacy_comment_format")
			if mark.Type == "link" {
				if href, ok := mark.Attrs["href"].(string); ok && href != node.Text {
					node.Text += " " + href
				}
			}
		}
		switch node.Type {
		case "doc", "paragraph", "hardBreak", "text":
		case "mention":
			id, _ := node.Attrs["id"].(string)
			id = cmp.Or(plan.Identities[id], id)
			if !slices.Contains(raw.Mentions, id) {
				raw.Mentions = append(raw.Mentions, id)
			}
			*node = document.Node{Type: "text"}
		default:
			plan.Warn("legacy_comment_format")
		}
		for i := range node.Content {
			visit(&node.Content[i])
		}
	}
	visit(&doc.Doc)
	raw.Text = doc.Text()
	if len(raw.Mentions) > 0 {
		raw.Text = strings.Trim(raw.Text, " \t")
		// The UI renders authorized mentions separately. A mention-only
		// comment still requires a nonempty plain-text body.
		if strings.TrimSpace(raw.Text) == "" {
			raw.Text = "@"
		}
	}
	in := records.CommentInput{ID: raw.ID, Text: raw.Text, Mentions: raw.Mentions, Attachments: raw.Attachments}
	if raw.Reply != nil {
		in.ReplyTo = *raw.Reply
	}
	if in.Validate() != nil {
		return archivedComment{}, transfer.SectionError("legacy_collaboration")
	}
	return raw.archivedComment, nil
}

func (t *recordTx) writeArchivedComments(comments map[string]archivedComment) error {
	if len(comments) == 0 {
		return nil
	}
	// Export order is unrelated to reply order. Check the graph in linear
	// time, and insert all replies in one statement for the self-reference.
	done := map[string]bool{}
	rows := make([]archivedComment, 0, len(comments))
	for id, comment := range comments {
		var path []string
		for !done[id] {
			if _, seen := done[id]; seen {
				return transfer.SectionError("legacy_collaboration")
			}
			done[id] = false
			path = append(path, id)
			if comments[id].Reply == nil {
				break
			}
			id = *comments[id].Reply
			if comments[id].Record != comment.Record || comments[id].Object != comment.Object {
				return transfer.SectionError("legacy_collaboration")
			}
		}
		for _, id := range path {
			done[id] = true
		}
		rows = append(rows, comment)
	}
	if len(rows) == 0 {
		return nil
	}
	var inserted int
	err := t.QueryRow(t.ctx, `WITH inserted AS (
 INSERT INTO `+recordComments+` (id,record_id,author_id,created_at,body,mentions,reply_to)
 SELECT c.id,c.record_id,c.author_id,c.created_at,c.body_text,c.mentions,c.reply_to
 FROM jsonb_to_recordset($1::jsonb) c(id uuid,record_id uuid,object_id text,author_id uuid,
  created_at timestamptz,body_text text,mentions uuid[],reply_to uuid)
 JOIN `+accountIdentities+` i ON i.id=c.record_id AND i.object_key=c.object_id
 JOIN `+accountUsers+` a ON a.id=c.author_id
 WHERE NOT EXISTS (SELECT FROM unnest(c.mentions) m WHERE NOT EXISTS (SELECT FROM `+accountUsers+` u WHERE u.id=m))
 RETURNING id,record_id,created_at
 ), latest AS (
 INSERT INTO `+commentChanges+`(record_id,comment_id)
 SELECT DISTINCT ON (record_id) record_id,id FROM inserted ORDER BY record_id,created_at DESC,id DESC
 )
 SELECT count(*) FROM inserted`, rows).Scan(&inserted)
	if err != nil {
		if errors.Is(recordError(err), records.ErrInvalid) {
			return transfer.SectionError("legacy_collaboration")
		}
		return recordError(err)
	}
	if inserted != len(rows) {
		return transfer.SectionError("legacy_collaboration")
	}
	return nil
}

type archivedEvent struct {
	pendingChange
	Sequence int64     `json:"sequence"`
	Created  time.Time `json:"created_at"`
	Author   string    `json:"author_id"`
}

func (t *recordTx) parseArchivedEvent(data []byte, plan *transfer.RestorePlan) (archivedEvent, error) {
	var raw struct {
		Object   string          `json:"object_id"`
		Record   string          `json:"record_id"`
		Type     string          `json:"event_type"`
		Sequence int64           `json:"sequence"`
		Created  time.Time       `json:"created_at"`
		Author   string          `json:"author_id"`
		Changes  json.RawMessage `json:"changes"`
	}
	if json.Unmarshal(data, &raw) != nil || raw.Sequence <= 0 || raw.Created.IsZero() || !records.ValidID(raw.Record) ||
		!t.cat.HasRecordObject(transfer.DestinationObject(raw.Object)) || raw.Author != "" && !records.ValidID(raw.Author) {
		return archivedEvent{}, transfer.SectionError("legacy_collaboration")
	}
	changes, err := jsonutil.ParseObject(raw.Changes)
	if err != nil {
		return archivedEvent{}, transfer.SectionError("legacy_collaboration")
	}
	event := archivedEvent{Sequence: raw.Sequence, Created: raw.Created, Author: cmp.Or(raw.Author, access.SystemUserID)}
	event.Object, event.ID = transfer.DestinationObject(raw.Object), raw.Record
	loc := transfer.WarningLocation{Object: raw.Object, Section: "history"}
	switch raw.Type {
	case "record.create", "record.update", "record.restore", "record.delete":
		event.Action = strings.TrimPrefix(raw.Type, "record.")
	case "record.calculate":
		event.Action = "update"
	default:
		plan.WarnAt("legacy_history", loc)
		return archivedEvent{}, nil
	}
	seen := map[string]bool{}
	var taskStatus map[string]map[string]any
	for source, value := range changes {
		loc.Field = source
		change, ok := value.(map[string]any)
		identity, _ := change["fieldId"].(string)
		if !ok || identity == "" {
			return archivedEvent{}, transfer.SectionError("legacy_collaboration")
		}
		key := transfer.DestinationField(raw.Object, source)
		field := t.defs.Objects[event.Object].Fields[key]
		// A retired or replaced field can share a name with an unrelated new
		// field. Only a source-qualified identity and compatible type are safe.
		if identity != raw.Object+"."+source {
			// Earlier writers could leave a physical UUID. Only the original
			// field registry could prove its generation, and v1 omits it.
			if records.ValidID(identity) {
				plan.WarnAt("legacy_history_identity", loc)
			} else if strings.HasPrefix(identity, "retired:") {
				plan.WarnAt("legacy_history_retired", loc)
			} else {
				plan.WarnAt("legacy_history", loc)
			}
			continue
		}
		change = maps.Clone(change)
		if !adaptArchivedField(plan, raw.Object, source, field.Type, change) || field.IsCredential() || field.Inactive() {
			plan.WarnAt("legacy_history", loc)
			continue
		}
		// Before taskOutcome existed, a workflow cancellation could be
		// the only change. Keep its private snapshot alongside the status.
		cancelled := source == "workflowStatus" && (change["before"] == "cancelled" || change["after"] == "cancelled")
		if raw.Object == "Task" && (key == "status" && source != key || cancelled) {
			if taskStatus == nil {
				taskStatus = map[string]map[string]any{}
			}
			taskStatus[source] = change
			if key == "status" {
				continue
			}
		}
		if seen[key] {
			return archivedEvent{}, transfer.SectionError("legacy_collaboration")
		}
		seen[key] = true
		var before, after historyValues
		convert := func(side string, dest *historyValues) bool {
			if change[side+"Present"] == false && side == "before" {
				return true
			}
			return t.archivedHistoryValue(plan, event.Object, key, change[side], dest)
		}
		if !convert("after", &after) || !convert("before", &before) {
			plan.WarnAt("legacy_history", loc)
			continue
		}
		mergeHistoryValue(&event.Before, before)
		mergeHistoryValue(&event.After, after)
	}
	if len(taskStatus) > 0 {
		if seen["status"] {
			return archivedEvent{}, transfer.SectionError("legacy_collaboration")
		}
		// A move to or from the backlog can supply a stage on only one
		// side. Resolve each side independently, after identity checks.
		for side, target := range map[string]*historyValues{"before": &event.Before, "after": &event.After} {
			value, present := archivedTaskStatus(taskStatus, side)
			if !present {
				continue
			}
			var status historyValues
			if !t.archivedHistoryValue(plan, "Task", "status", value, &status) {
				loc.Field = "status"
				plan.WarnAt("legacy_history", loc)
				continue
			}
			mergeHistoryValue(target, status)
		}
	}
	if event.Action == "update" && len(event.After.Columns)+len(event.After.Links) == 0 {
		return archivedEvent{}, nil
	}
	return event, nil
}

func archivedTaskStatus(changes map[string]map[string]any, side string) (any, bool) {
	present := false
	for _, field := range []string{"stageId", "taskOutcome", "workflowStatus", "completed"} {
		change := changes[field]
		if change == nil || side == "before" && change["beforePresent"] == false {
			continue
		}
		if field == "workflowStatus" && change[side] != "cancelled" {
			continue
		}
		present = true
		if value := change[side]; value != nil {
			return value, true
		}
	}
	return nil, present
}

// Only known physical migrations can bridge different source and
// destination types. Arbitrary reusing of a field name is never enough.
func adaptArchivedField(plan *transfer.RestorePlan, object, source, destination string, change map[string]any) bool {
	typeName, _ := change["fieldType"].(string)
	if destination == "" || typeName == "" {
		return false
	}
	if object == "Task" && source == "taskOutcome" {
		if typeName != "enum" || destination != "enum" {
			return false
		}
		for _, side := range []string{"before", "after"} {
			if change[side] != nil {
				value, _ := change[side].(string)
				status := transfer.TaskOutcomeStatus(value)
				if status == "" {
					return false
				}
				change[side] = status
			}
		}
		return true
	}
	if destination == source {
		switch source {
		case "createdAt", "updatedAt":
			return typeName == "datetime"
		case "createdBy", "updatedBy":
			return typeName == "relation"
		}
	}
	if destination == typeName {
		return true
	}
	switch destination {
	case "email", "phone", "multi_email", "multi_phone":
		return archivedContactField(object, source, typeName, destination, change)
	}
	switch object + "." + source {
	case "User.accountType":
		if typeName != "short_text" || destination != "enum" {
			return false
		}
		for _, side := range []string{"before", "after"} {
			switch change[side] {
			case nil, "user", "api", "system":
			case "human":
				change[side] = "user"
			default:
				return false
			}
		}
		return true
	case "Task.boardId", "Task.typeId", "Task.stageId":
		if typeName != "short_text" || source == "stageId" && destination != "enum" || source != "stageId" && destination != "relation" {
			return false
		}
		for _, side := range []string{"before", "after"} {
			if change[side] == nil {
				continue
			}
			id, _ := change[side].(string)
			value := plan.TaskHistoryTarget(source, id)
			if value == "" {
				return false
			}
			if source == "stageId" {
				change[side] = value
			} else {
				target := "TaskBoard"
				if source == "typeId" {
					target = "TaskType"
				}
				change[side] = map[string]any{"objectKey": target, "id": value}
			}
		}
		return true
	case "Task.completed":
		if typeName != "boolean" || destination != "enum" {
			return false
		}
		for _, side := range []string{"before", "after"} {
			if change[side] == nil {
				continue
			}
			done, ok := change[side].(bool)
			if !ok {
				return false
			}
			change[side] = "open"
			if done {
				change[side] = "completed"
			}
		}
		return true
	case "Task.descriptionMarkdown", "Task.description":
		if destination != "rich_text" || typeName != "short_text" && typeName != "long_text" {
			return false
		}
		for _, side := range []string{"before", "after"} {
			if change[side] == nil {
				continue
			}
			root, err := transfer.TaskDescriptionRoot(change[side])
			if err != nil {
				return false
			}
			change[side] = root
		}
		return true
	case "Task.duration":
		return typeName == "duration" && destination == "integer"
	case "Task.lists":
		return typeName == "relation_many" && destination == "relation"
	case "TaskList.owner":
		return typeName == "relation" && destination == "relation_many"
	}
	return false
}

// V1 upgraded these exact text fields in place, keeping their identities
// and the old types in earlier feed entries. Preserve the historical text
// without applying today's address validation or default phone country.
func archivedContactField(object, source, previous, destination string, change map[string]any) bool {
	if previous != "short_text" && previous != "long_text" && previous != "string_array" {
		return false
	}
	switch source {
	case "email":
		return object != "User" && destination == "email" && previous != "string_array"
	case "phone", "phoneNumber":
		return destination == "phone" && previous != "string_array"
	case "emails":
		if destination != "multi_email" {
			return false
		}
	case "phones", "phoneNumbers":
		if destination != "multi_phone" {
			return false
		}
	default:
		return false
	}
	if previous == "string_array" {
		return true // archivedHistoryValue checks the individual items.
	}
	for _, side := range []string{"before", "after"} {
		if change[side] == nil {
			continue
		}
		text, ok := change[side].(string)
		if !ok {
			return false
		}
		// The v1 upgrade split explicit separators, never spaces in a phone.
		items := []any{}
		for _, part := range strings.FieldsFunc(text, func(r rune) bool { return strings.ContainsRune(",;\r\n", r) }) {
			if part = strings.TrimSpace(part); part != "" {
				items = append(items, part)
			}
		}
		change[side] = items
	}
	return true
}

func mergeHistoryValue(target *historyValues, field historyValues) {
	for key, value := range field.Columns {
		if target.Columns == nil {
			target.Columns = map[string]json.RawMessage{}
		}
		target.Columns[key] = value
	}
	for key, value := range field.Links {
		if target.Links == nil {
			target.Links = map[string][]records.Ref{}
		}
		target.Links[key] = value
	}
}

func (t *recordTx) archivedHistoryValue(plan *transfer.RestorePlan, object, key string, value any, target *historyValues) bool {
	field := t.defs.Objects[object].Fields[key]
	ft := t.defs.FieldTypes[field.Type]
	attrs := t.editorFields[object][key]
	if len(attrs) == 0 {
		return false
	}
	if ft.Relation != "" {
		var links []records.Ref
		items, plural := value.([]any)
		if !plural && value != nil {
			items = []any{value}
		}
		if field.Type != "relation_many" && len(items) > 1 {
			return false
		}
		for _, item := range items {
			row, _ := item.(map[string]any)
			owner, _ := row["objectKey"].(string)
			owner = transfer.DestinationObject(owner)
			id, _ := row["id"].(string)
			if !slices.Contains(t.defs.Objects[object].Relations[key].Targets, owner) || !records.ValidID(id) {
				return false
			}
			links = append(links, records.Ref{Object: owner, ID: cmp.Or(plan.Identities[id], id)})
		}
		target.Links = map[string][]records.Ref{key: links}
		return true
	}
	if field.Type == "attachments" || field.Type == "attachment" {
		return false
	}
	if field.Type == "rich_text" && value != nil {
		doc, err := document.Parse(map[string]any{"schemaVersion": document.Version, "doc": value})
		if err != nil {
			return false
		}
		value = doc
	}
	target.Columns = map[string]json.RawMessage{}
	if ft.Collection {
		if len(ft.Attributes) != 1 {
			return false
		}
		items, ok := value.([]any)
		if value != nil && !ok {
			return false
		}
		for _, item := range items {
			if _, ok := records.QueryScalar(attrs[0].Kind, item); !ok {
				return false
			}
		}
		target.Columns[key], _ = json.Marshal(value)
		return true
	}
	if field.Type == "currency" {
		var currency any
		if value != nil && json.Unmarshal(field.Settings["currency"], &currency) != nil {
			return false
		}
		amount, ok := records.QueryScalar("decimal", value)
		if !ok {
			return false
		}
		target.Columns[key+"Value"], _ = json.Marshal(amount)
		target.Columns[key+"Currency"], _ = json.Marshal(currency)
		return true
	}
	if len(attrs) != 1 {
		return false
	}
	a := attrs[0]
	if a.Kind == "result" {
		calc, ok := t.cat.Computation(object, key)
		if !ok || !calc.Stored {
			return false
		}
		a.Kind = calc.Program.Result
	}
	if field.Type != "rich_text" {
		scalar, ok := records.QueryScalar(a.Kind, value)
		if !ok {
			return false
		}
		value = scalar
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return false
	}
	target.Columns[a.Key] = raw
	return true
}

func (t *recordTx) writeArchivedEvents(events []archivedEvent) error {
	if len(events) == 0 {
		return nil
	}
	slices.SortFunc(events, func(a, b archivedEvent) int { return cmp.Compare(a.Sequence, b.Sequence) })
	for i := 1; i < len(events); i++ {
		if events[i-1].Sequence == events[i].Sequence {
			return transfer.SectionError("legacy_collaboration")
		}
	}
	// Allocate fresh event IDs under the normal journal lock. Source events
	// have a sequence but no record version, so use the imported version.
	if _, err := t.Exec(t.ctx, changeCommitLock); err != nil {
		return err
	}
	tag, err := t.Exec(t.ctx, `INSERT INTO `+recordChanges+`(object_key,record_id,version,action,actor_id,changed_at,values_before,values_after)
 SELECT e.object_key,e.record_id,coalesce(l.version,1),e.action,e.author_id,e.created_at,e.values_before,e.values_after
 FROM jsonb_to_recordset($1::jsonb) e(object_key text,record_id uuid,action text,author_id uuid,
  created_at timestamptz,values_before jsonb,values_after jsonb,sequence bigint)
 JOIN `+accountIdentities+` i ON i.id=e.record_id AND i.object_key=e.object_key
 JOIN `+accountUsers+` a ON a.id=e.author_id
 LEFT JOIN `+lifecycle+` l ON l.id=e.record_id
 ORDER BY e.sequence`, events)
	if err != nil {
		return recordError(err)
	}
	if tag.RowsAffected() != int64(len(events)) {
		return transfer.SectionError("legacy_collaboration")
	}
	return nil
}
