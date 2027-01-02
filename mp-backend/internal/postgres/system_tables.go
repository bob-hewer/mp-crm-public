package postgres

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

// The order follows the private stores' foreign keys. Session guards, OIDs,
// login throttles, queues, physical destinations, staged files and leases
// belong to the host. Search documents are rebuilt from the restored rows.
var systemPrivateTables = []string{
	administrators, accountCredentials, recordKeys, preferenceStore, lifecycle, recordMerges,
	transferHistory, upsertConflicts, layouts, tagStore, savedViews, viewPreferences,
	boardVersions, boardPositions, webhookSubscriptions, outgoingRules, outgoingVersions,
	outgoingLaunches, workflowDrafts, workflowVersions, workflowActions, workflowRuns,
	workflowHistory, pipelineVisits, recordChanges, recordComments, commentUploads,
	recordFavorites, recordInbox, commentChanges, personalChanges, taskColumnRules,
	taskState, taskDigests, taskContexts, numberCounters, returnedNumbers, recordNumbers,
	recordNamespace + ".placement_labels", recordUploads,
	jobNamespace + ".jobs", jobNamespace + ".results", jobNamespace + ".schedules",
}

const systemIdentityTable = "mpcrm_data." + schema.IdentityTable

func systemObject(key string) string { return "mpcrm_data." + schema.ObjectTable(key) }

func systemNames(model schema.Model) []string {
	names := []string{systemIdentityTable}
	for _, key := range sortedKeys(model.Tables) {
		if key != schema.IdentityTable {
			names = append(names, "mpcrm_data."+key)
		}
	}
	return append(names, systemPrivateTables...)
}

func (row systemRow) text(key string) string {
	var out string
	_ = json.Unmarshal(row[key], &out)
	return out
}

// These predicates exclude transient capabilities, unfinished uploads and
// host jobs. A restored historical run must never become runnable again.
func systemSelect(name string) string {
	projection, where := "to_jsonb(t)", ""
	switch name {
	case accountCredentials:
		projection += " - 'reset_digest' - 'reset_issuer' - 'reset_expires'"
	case transferHistory:
		where = " WHERE finished_at IS NOT NULL"
	case commentUploads:
		where = " WHERE comment_id IS NOT NULL"
	case recordUploads:
		projection = `jsonb_build_object('id',id,'owner_id',owner_id,'object_key',object_key,'field_key',field_key,'bound_to',bound_to,'file_name',file_name,'variant',variant,'original',original,'image',image,'sha256',meta->>'sha256','size',meta->'size')`
		where = " WHERE bound_to IS NOT NULL"
	case jobNamespace + ".jobs":
		projection += " - 'queue_id'"
		where = " WHERE (state IN ('succeeded','failed','canceled') OR (state='queued' AND group_id='workflows' AND kind IN ('task_timer','workflow_step'))) AND group_id<>'storage' AND subject_id<>''"
	case jobNamespace + ".results":
		where = " WHERE job_id IN (SELECT id FROM mpcrm_jobs.jobs WHERE state IN ('succeeded','failed','canceled') AND group_id<>'storage' AND subject_id<>'')"
	case jobNamespace + ".schedules":
		where = " WHERE subject_id<>''"
	}
	return "SELECT " + projection + " FROM " + name + " t" + where + " ORDER BY 1"
}

func readSystem(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, model schema.Model) (systemSnapshot, error) {
	var data systemSnapshot
	l := c.Layers()
	if l == nil || model.Stage != nil {
		return data, systemError("incompatible")
	}
	var busy bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+pendingRoleACL+")").Scan(&busy); err != nil {
		return data, err
	}
	if busy {
		return data, systemError("busy")
	}
	if _, err := tx.Exec(ctx, "SET LOCAL TIME ZONE 'UTC'"); err != nil {
		return data, err
	}
	data.Factory = l.Factory.Fingerprint()
	data.Custom = l.Custom
	data.Tables = systemTables{}
	data.Retired = model.Retired
	data.Archives = map[string]map[string]string{}
	for key := range c.Definitions().Objects {
		columns := map[string]string{}
		for column, kind := range model.Tables[schema.ObjectTable(key)] {
			if strings.HasPrefix(column, "archive_") {
				columns[column] = kind
			}
		}
		if len(columns) > 0 {
			data.Archives[key] = columns
		}
	}
	size := 0
	for _, name := range systemNames(model) {
		rows, err := tx.Query(ctx, systemSelect(name))
		if err != nil {
			return data, err
		}
		list := []systemRow{}
		var raw []byte
		_, err = pgx.ForEachRow(rows, []any{&raw}, func() error {
			size += len(raw)
			if size > maxSystemPlaintext {
				return systemError("size")
			}
			var row systemRow
			var compact bytes.Buffer
			if err := json.Compact(&compact, raw); err != nil {
				return err
			}
			if err := json.Unmarshal(compact.Bytes(), &row); err != nil {
				return err
			}
			list = append(list, row)
			return nil
		})
		if err != nil {
			return data, err
		}
		data.Tables[name] = list
	}
	return data, nil
}

func (s systemSnapshot) compile(active *metadata.Catalog) (*metadata.Catalog, error) {
	l := *active.Layers()
	if s.Factory != l.Factory.Fingerprint() {
		return nil, systemError("incompatible")
	}
	keys := metadata.RoleKeys{}
	for _, row := range s.Tables[systemObject("Role")] {
		id, key := row.text("id"), row.text(schema.AttributeColumn("key"))
		if !metadata.ValidRoleKey(key) || !records.ValidID(id) || keys[key] != "" {
			return nil, systemError("dependency")
		}
		keys[key] = id
	}
	hops := active.MaxHops()
	c, err := (metadata.Compiler{MaxHops: &hops}).LoadPublicationMessages(l.Factory, s.Custom, nil, nil, nil, nil, nil, keys, nil)
	if err != nil || c.MissingInverseFields() || !c.HasFactoryGeneral() {
		return nil, systemError("dependency")
	}
	l.Custom, l.Digest, l.CompiledHash = s.Custom, c.Digest(), ""
	return c.WithLayers(l), nil
}

func (s systemSnapshot) validate(model schema.Model) error {
	names := systemNames(model)
	if len(s.Tables) != len(names) {
		return systemError("incompatible")
	}
	for _, name := range names {
		if s.Tables[name] == nil {
			return systemError("incompatible")
		}
	}
	identities := map[string]string{}
	for _, row := range s.Tables[systemIdentityTable] {
		id, key := row.text("id"), row.text("object_key")
		if !records.ValidID(id) || !metadata.ValidObjectKey(key) || identities[id] != "" {
			return systemError("dependency")
		}
		identities[id] = key
	}
	for table, columns := range model.Tables {
		if table == schema.IdentityTable {
			continue
		}
		for _, row := range s.Tables["mpcrm_data."+table] {
			if len(row) != len(columns)+1 || row["id"] == nil {
				return systemError("incompatible")
			}
			for key := range columns {
				if row[key] == nil {
					return systemError("incompatible")
				}
			}
			if strings.HasPrefix(table, "obj_") {
				id := row.text("id")
				if schema.ObjectTable(identities[id]) != table {
					return systemError("dependency")
				}
				delete(identities, id)
			}
		}
	}
	if len(identities) > 0 {
		return systemError("dependency")
	}
	for _, row := range s.Tables[accountCredentials] {
		if !iam.SupportedVerifier(row.text("verifier")) {
			return systemError("secret")
		}
		for _, key := range []string{"reset_issuer", "reset_digest", "reset_expires"} {
			delete(row, key)
		}
	}
	return s.validateTimers()
}

// Timers retain their actor, credential and generation. Worker admission
// and every subsequent step still recheck access under the restored model.
func (s systemSnapshot) validateTimers() error {
	users := rowsByID(s.Tables[systemObject("User")])
	steps := map[stepTicket]string{}
	timers := map[taskTicket]bool{}
	for _, row := range s.Tables[jobNamespace+".jobs"] {
		delete(row, "queue_id")
		if row.text("state") != "queued" {
			if !slices.Contains([]string{"succeeded", "failed", "canceled"}, row.text("state")) || row.text("group_id") == "storage" || row.text("subject_id") == "" {
				return systemError("dependency")
			}
			continue
		}
		actor := row.text("subject_id")
		if row.text("group_id") != workflows.Group || users[actor] == nil || row.text("token") != "" {
			return systemError("timer")
		}
		switch row.text("kind") {
		case TaskJobKind:
			var ticket taskTicket
			if json.Unmarshal(row["payload"], &ticket) != nil || !records.ValidID(ticket.ID) || ticket.Revision < 1 || !slices.Contains([]string{"repeat", "reminder", "digest"}, ticket.Kind) {
				return systemError("timer")
			}
			ticket.KeyID = ""
			if timers[ticket] {
				return systemError("timer")
			}
			timers[ticket] = true
		case workflows.JobKind:
			var ticket stepTicket
			if json.Unmarshal(row["payload"], &ticket) != nil || !records.ValidID(ticket.ID) || steps[ticket] != "" {
				return systemError("timer")
			}
			steps[ticket] = actor
		default:
			return systemError("timer")
		}
	}
	for _, task := range s.Tables[taskState] {
		var generation int64
		if json.Unmarshal(task["generation"], &generation) != nil {
			return systemError("timer")
		}
		for column, kind := range map[string]string{"next_at": "repeat", "reminder_at": "reminder"} {
			if task.text(column) != "" && !timers[taskTicket{ID: task.text("id"), Revision: generation, Kind: kind}] {
				return systemError("timer")
			}
		}
	}
	for _, run := range s.Tables[workflowRuns] {
		if run.text("status") != "pending" {
			continue
		}
		ticket := stepTicket{ID: run.text("id"), Node: run.text("node"), KeyID: run.text("credential")}
		if json.Unmarshal(run["iteration"], &ticket.Iteration) != nil || steps[ticket] != run.text("actor") {
			return systemError("timer")
		}
	}
	return nil
}

func clearSystem(ctx context.Context, tx pgx.Tx) error {
	if _, err := tx.Exec(ctx, `UPDATE `+recordUploads+` SET bound_to=NULL WHERE bound_to IS NOT NULL;
 DELETE FROM `+invitations+`; DELETE FROM `+recordReplays+`; DELETE FROM `+recordSelections+`;
 DELETE FROM `+draftReservations+`; DELETE FROM `+pushSubscriptions+`; DELETE FROM `+searchDocuments+`;
 DELETE FROM mpcrm_jobs.import_pages WHERE job_id IN (SELECT id FROM mpcrm_jobs.jobs WHERE group_id<>'storage' AND subject_id<>'')`); err != nil {
		return err
	}
	for _, name := range slices.Backward(systemPrivateTables) {
		query := "DELETE FROM " + name
		switch name {
		case recordUploads:
			continue
		case jobNamespace + ".jobs":
			query += " WHERE group_id<>'storage' AND subject_id<>''"
		case jobNamespace + ".results":
			query += " WHERE job_id IN (SELECT id FROM mpcrm_jobs.jobs WHERE group_id<>'storage' AND subject_id<>'')"
		case jobNamespace + ".schedules":
			query += " WHERE subject_id<>''"
		}
		if _, err := tx.Exec(ctx, query); err != nil {
			return err
		}
	}
	return nil
}

func writeSystem(ctx context.Context, tx pgx.Tx, model schema.Model, data systemTables) error {
	for _, name := range systemNames(model) {
		if name == recordUploads {
			continue
		}
		rows := data[name]
		// Use only trusted names from the server model and constants above.
		// Values go through PostgreSQL's real input types, keys and checks.
		if len(rows) == 0 {
			continue
		}
		raw, err := json.Marshal(rows)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, "INSERT INTO "+name+" OVERRIDING SYSTEM VALUE SELECT * FROM jsonb_populate_recordset(NULL::"+name+",$1::jsonb)", raw); err != nil {
			return fmt.Errorf("restore %s: %w", name, err)
		}
	}
	// ALTER SEQUENCE RESTART is transactional. setval would leak preview IDs.
	for name, col := range map[string]string{layouts: "version", pipelineVisits: "visit_id", recordChanges: "event_id", workflowHistory: "seq"} {
		var sequence string
		var next int64
		if err := tx.QueryRow(ctx, "SELECT pg_get_serial_sequence($1,$2),coalesce(max("+col+"),0)+1 FROM "+name, name, col).Scan(&sequence, &next); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, fmt.Sprintf("ALTER SEQUENCE %s RESTART WITH %d", sequence, next)); err != nil {
			return err
		}
	}
	return nil
}

func validateSystem(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	var valid bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+activeHuman+" JOIN "+administrators+" a ON a.user_id=u.id) AND NOT EXISTS(SELECT FROM "+accountUsers+" u LEFT JOIN "+accountCredentials+" c ON c.user_id=u.id WHERE u."+attr("userType")+"='user' AND c.user_id IS NULL)").Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return systemError("secret")
	}
	keys, _, err := loadRoleKeys(ctx, tx, true, true)
	if err != nil || !maps.Equal(keys, c.RoleIdentities()) {
		return systemError("dependency")
	}
	if err := prepareSearchDocuments(ctx, tx, nil, c); err != nil {
		return err
	}
	if err := verifyPrivateStorage(ctx, tx, c); err != nil {
		return err
	}
	if err := bumpRecordACLRevision(ctx, tx); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "UPDATE "+accountRegistration+" SET sealed=true,archive_restored=true WHERE singleton"); err != nil {
		return err
	}
	return storeCatalogSources(ctx, tx, c)
}

// A freshly registered destination has two protected seed records and the
// bootstrap administrator. The latter is replaced at first deployment.
func (s systemSnapshot) initialInstallation() bool {
	if len(s.Archives) != 0 || len(s.Retired) != 0 {
		return false
	}
	for _, row := range s.Tables[preferenceStore] {
		if row.text("user_id") != "" || string(row["settings"]) != "{}" {
			return false
		}
	}
	for _, row := range s.Tables[tagStore] {
		if string(row["items"]) != "[]" {
			return false
		}
	}

	if len(s.Tables[systemIdentityTable]) != 3 || len(s.Tables[administrators]) != 1 || len(s.Tables[accountCredentials]) != 1 || len(s.Tables[systemObject("User")]) != 2 || len(s.Tables[systemObject("Role")]) != 1 {
		return false
	}
	for _, key := range []string{"User", "Role"} {
		for _, row := range s.Tables[systemObject(key)] {
			if row.text(schema.AttributeColumn("updatedAt")) != row.text(schema.AttributeColumn("createdAt")) {
				return false
			}
		}
	}
	for _, table := range []string{recordKeys, recordChanges, recordComments, layouts, savedViews, viewPreferences, webhookSubscriptions, outgoingRules, workflowDrafts, recordUploads, jobNamespace + ".schedules"} {
		if len(s.Tables[table]) != 0 {
			return false
		}
	}
	for path, raw := range s.Custom {
		// Only the untouched installation document is disposable. Any edit
		// must keep the normal transfer review, even in an empty directory.
		if path == "definition/objects/Contact.json" {
			var body map[string]any
			if json.Unmarshal([]byte(metadata.InitialContact), &body) != nil {
				return false
			}
			if initial, err := metadata.CanonicalDocument(body, 1, 1); err == nil && bytes.Equal(raw, initial) {
				continue
			}
		}
		if !strings.HasPrefix(path, "acl/") {
			return false
		}
	}
	return true
}

// A package can only supplement the locally projected model with inert
// columns on known objects. Validate identifiers and storage kinds against
// the ordinary schema vocabulary before the migration planner sees them.
func (s systemSnapshot) includeHistory(model *schema.Model) error {
	model.Retired = s.Retired
	for object, columns := range s.Archives {
		table := model.Tables[schema.ObjectTable(object)]
		if !metadata.ValidObjectKey(object) || table == nil {
			return systemError("incompatible")
		}
		for name, kind := range columns {
			if !strings.HasPrefix(name, "archive_") || table[name] != "" {
				return systemError("incompatible")
			}
			table[name] = kind
		}
	}
	if model.Validate() != nil {
		return systemError("incompatible")
	}
	return nil
}
