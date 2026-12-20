package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/iam"
)

// Under the catalog publication lock, give each existing list or CRM task
// workspace its first board. Old TaskList.board selections can be shared by
// multiple lists, so leave those links intact and never infer ownership.
func reconcileTaskBoards(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	if _, ok := c.RelationBinding("TaskBoard", "list"); !ok {
		return nil // Catalog pinned before board ownership was introduced.
	}
	// Any business record, including an editable board, prevents first
	// administrator registration. Never seed a fresh, unclaimed installation.
	var registered bool
	if err := tx.QueryRow(ctx, "SELECT sealed FROM "+accountRegistration+" WHERE singleton").Scan(&registered); err != nil || !registered {
		return err
	}
	var objects []string
	for object := range c.RecordObjects() {
		if taskBoardObject(c, object) {
			objects = append(objects, object)
		}
	}
	var names, outcomes []string
	for _, column := range initialTaskStages {
		names = append(names, column.Name)
		outcomes = append(outcomes, column.Outcome)
	}
	// Only insert columns for boards created by this statement. An existing
	// board can intentionally have no columns or its own terminal stages.
	_, err := tx.Exec(ctx, `WITH active AS MATERIALIZED (
		SELECT b.id, b.`+attr("listId")+` AS list_id, b.`+attr("crmObject")+` AS crm_object
		FROM `+objectTable("TaskBoard")+` b JOIN `+lifecycle+` l USING (id)
		WHERE l.deleted_at IS NULL
	), missing AS (
		SELECT o.id AS list_id, NULL::text AS crm_object
		FROM `+objectTable("TaskList")+` o JOIN `+lifecycle+` l USING (id)
		WHERE l.deleted_at IS NULL
			AND NOT EXISTS (SELECT FROM active WHERE id=o.`+attr("boardId")+`)
			AND NOT EXISTS (SELECT FROM active WHERE list_id=o.id)
		UNION ALL
		SELECT NULL::uuid, object_key FROM unnest($1::text[]) AS object_key
		WHERE NOT EXISTS (SELECT FROM active WHERE crm_object=object_key)
	), seeds AS MATERIALIZED (
		SELECT pg_catalog.gen_random_uuid() AS id, list_id, crm_object FROM missing
	), identities AS (
		INSERT INTO `+accountIdentities+`(id,object_key)
		SELECT id,'TaskBoard' FROM seeds RETURNING id
	), boards AS (
		INSERT INTO `+objectTable("TaskBoard")+`(id,`+attr("name")+`,`+attr("listId")+`,`+attr("crmObject")+`,
			`+attr("createdAt")+`,`+attr("updatedAt")+`,`+attr("createdById")+`,`+attr("updatedById")+`)
		SELECT id,$2,list_id,crm_object,now(),now(),$3,$3 FROM seeds JOIN identities USING (id)
		RETURNING id
	), columns AS MATERIALIZED (
		SELECT pg_catalog.gen_random_uuid() AS id, b.id AS board_id, c.name, c.outcome, c.ord-1 AS position
		FROM boards b CROSS JOIN unnest($4::text[], $5::text[]) WITH ORDINALITY AS c(name,outcome,ord)
	), column_ids AS (
		INSERT INTO `+accountIdentities+`(id,object_key)
		SELECT id,'TaskStage' FROM columns RETURNING id
	), stages AS (
		INSERT INTO `+objectTable("TaskStage")+`(id,`+attr("name")+`,`+attr("boardId")+`,`+attr("outcome")+`,`+attr("position")+`,
			`+attr("createdAt")+`,`+attr("updatedAt")+`,`+attr("createdById")+`,`+attr("updatedById")+`)
		SELECT id,name,board_id,outcome,position,now(),now(),$3,$3 FROM columns JOIN column_ids USING (id)
		RETURNING id
	)
	INSERT INTO `+lifecycle+`(id,version) SELECT id,1 FROM boards UNION ALL SELECT id,1 FROM stages`,
		objects, defaultTaskBoardName, iam.SystemUserID, names, outcomes)
	return err
}

// Before the board had a mode, every configured resource was required.
// Promote only those boards once, including archived boards. A null flag
// in a later catalog is a manual board and must stay that way.
func upgradeBoardBooking(ctx context.Context, tx pgx.Tx, prior *metadata.Catalog, board metadata.Object) error {
	if prior == nil {
		return nil
	}
	if _, _, exists := prior.RecordField("TaskBoard", "autoBooking"); exists ||
		board.Fields["autoBooking"].Type != "boolean" || board.Fields["resources"].Type != "relation_many" {
		return nil
	}
	_, err := tx.Exec(ctx, "UPDATE "+objectTable("TaskBoard")+" b SET "+attr("autoBooking")+"=true WHERE EXISTS (SELECT FROM "+
		edgeTable("TaskBoard", "resources")+" req WHERE req.source_id=b.id)")
	return err
}
