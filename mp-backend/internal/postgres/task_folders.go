package postgres

import (
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// An invitation makes a list readable, but never its owner's placement.
// Apply the same row and field masks to the folder index and its inverse,
// including legacy folders that mix personal and shared lists.
func (t *recordTx) taskPlacementVisible(args *[]any) string {
	if t.membership == nil || !records.ReadableField(t.cat, t.actor, "TaskList", "folder") {
		return "FALSE"
	}
	d, ok := t.cat.RecordPermissions("TaskList", *t.membership)
	if !ok || !d.AllowsObject("TaskList", "read") {
		return "FALSE"
	}
	readable := readableMasks("TaskList", func(mask metadata.RowScopes) bool {
		return d.Permits("read", mask, "") && d.PermitsValue("read", mask, "folder", "folderId")
	})
	if len(readable) == 0 {
		return "FALSE"
	}
	return t.scopeExpr("TaskList", d, d.RequiredScopes("read"), args) + " IN (" + strings.Join(readable, ",") + ")"
}

func (t *recordTx) taskFolderPlacements(args *[]any) string {
	return " FROM " + objectTable("TaskList") + " o WHERE " +
		activeKeyPredicate("TaskList", "o") + "o." + attr("folderId") + " IS NOT NULL AND " + t.taskPlacementVisible(args)
}

func (t *recordTx) taskFolderVisibility(args *[]any) string {
	// Only a physically empty folder is shared without a visible placement.
	// Check all links, including those hidden by membership or field grants.
	// Legacy catalogs have a folder FK but no inverse list position yet.
	return "(o.id IN (SELECT o." + attr("folderId") + t.taskFolderPlacements(args) + ")" +
		" OR NOT EXISTS (SELECT FROM " + objectTable("TaskList") + " tl WHERE tl." + attr("folderId") + "=o.id))"
}

func taskFolderInverse(b metadata.RelationBinding) bool {
	return b.Reversed && b.OwnerObject == "TaskList" && b.OwnerField == "folder"
}

// Only presentation reads use the filtered edge set. Mutation checks,
// retention and history must keep the complete physical relation.
func (t *recordTx) projectedRelationStorage(b metadata.RelationBinding, args *[]any) (table, anchor, member string) {
	table, anchor, member = relationStorage(b)
	if taskFolderInverse(b) {
		table = "(SELECT o.id,o." + attr("folderId") + ",o." + positionColumn(b) + t.taskFolderPlacements(args) + ")"
	}
	return table, anchor, member
}
