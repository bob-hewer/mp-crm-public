package postgres

import (
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

// Ownership is a property of the stored graph. Never use a caller-filtered
// path to classify a task: a hidden ancestor would turn it into an ordinary
// task. Imported placements can predate their first record link.
func (t *recordTx) taskCRMPlacements() string {
	owners := "SELECT c.task_id,i.object_key,c.context_id FROM " + taskContexts + " c JOIN " + accountIdentities + " i ON i.id=c.context_id WHERE c.crm_root"
	if _, _, ok := t.cat.RecordField("Task", "importedLocationObject"); !ok {
		return owners
	}
	object := "legacy." + attr("importedLocationObject")
	return owners + " UNION ALL SELECT legacy.id," + object + ",link.context_id FROM " + objectTable("Task") + " legacy" +
		" LEFT JOIN (SELECT c.task_id,i.object_key,c.context_id FROM " + taskContexts + " c JOIN " + accountIdentities + " i ON i.id=c.context_id) link" +
		" ON link.task_id=legacy.id AND link.object_key=" + object + " WHERE legacy." + attr("importedLocation") + "='crm'"
}

func (t *recordTx) taskCRMReader(object string, member access.Membership) (metadata.RecordAccess, bool) {
	if !eligibleTaskContext(t.cat, object) || !t.cat.ObjectUse(object).Visible || taskPrivateObject(object) {
		return metadata.RecordAccess{}, false
	}
	d, ok := t.cat.RecordPermissions(object, member)
	return d, ok && d.AllowsObject(object, "read")
}

func (t *recordTx) taskCRMVisibility(args *[]any) string {
	var unrestricted, permitted []string
	if t.membership != nil && t.cat.AllowsResource("admin", "crm", "read", *t.membership) {
		for _, object := range sortedKeys(t.defs.Objects) {
			d, ok := t.taskCRMReader(object, *t.membership)
			if !ok {
				continue
			}
			if d.Scopes("read")&metadata.ScopeAll != 0 {
				unrestricted = append(unrestricted, object)
				continue
			}
			permitted = append(permitted, "(p.object_key="+addArg(args, object)+" AND (p.context_id IS NULL OR EXISTS (SELECT FROM "+
				objectTable(object)+" o WHERE o.id=p.context_id AND "+t.scopeFilter(object, d, "read", args)+")))")
		}
	}
	if len(unrestricted) > 0 {
		permitted = append(permitted, "p.object_key=ANY("+addArg(args, unrestricted)+"::text[])")
	}
	denied := ""
	if len(permitted) > 0 {
		denied = " WHERE (" + strings.Join(permitted, " OR ") + ") IS NOT TRUE"
	}
	return t.excludeTaskCRMBranches(denied)
}

// Access checks exclude denied placements. Inbox excludes all placements,
// including descendants with a hidden parent. UNION also stops legacy cycles.
func (t *recordTx) excludeTaskCRMBranches(placementFilter string) string {
	return "o.id NOT IN (WITH RECURSIVE hidden(id) AS (SELECT p.task_id FROM (" + t.taskCRMPlacements() + ") p" + placementFilter +
		" UNION SELECT child.id FROM " + objectTable("Task") + " child JOIN hidden h ON h.id=child." + attr("parentTaskId") + ") SELECT id FROM hidden)"
}
