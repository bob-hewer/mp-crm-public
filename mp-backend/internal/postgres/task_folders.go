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
	return "SELECT o.id,o." + attr("folderId") + " FROM " + objectTable("TaskList") + " o WHERE " +
		activeKeyPredicate("TaskList", "o") + "o." + attr("folderId") + " IS NOT NULL AND " + t.taskPlacementVisible(args)
}

func (t *recordTx) taskFolderVisibility(d metadata.RecordAccess, args *[]any) string {
	visible := "o.id IN (SELECT " + attr("folderId") + " FROM (" + t.taskFolderPlacements(args) + ") placements)"
	// A manager needs to select a newly created folder before attaching
	// the first list. Never treat a folder with hidden lists as empty.
	if d.AllowsObject("TaskFolder", "create") || d.AllowsObject("TaskFolder", "update") {
		visible = "(" + visible + " OR (o." + attr("createdById") + "=" + addArg(args, t.actor.SubjectID) + "::uuid AND NOT EXISTS (SELECT FROM " +
			objectTable("TaskList") + " tl WHERE tl." + attr("folderId") + "=o.id)))"
	}
	return visible
}

func taskFolderInverse(b metadata.RelationBinding) bool {
	return b.Reversed && b.OwnerObject == "TaskList" && b.OwnerField == "folder"
}

// Only presentation reads use the filtered edge set. Mutation checks,
// retention and history must keep the complete physical relation.
func (t *recordTx) projectedRelationStorage(b metadata.RelationBinding, args *[]any) (table, anchor, member string) {
	table, anchor, member = relationStorage(b)
	if taskFolderInverse(b) {
		table = "(" + t.taskFolderPlacements(args) + ")"
	}
	return table, anchor, member
}
