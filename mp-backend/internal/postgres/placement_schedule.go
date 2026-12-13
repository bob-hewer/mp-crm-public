package postgres

import (
	"bytes"
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
)

const placementSchedule = "15b84af7-4448-4932-b548-107aa12fc9c4"
const AttachmentPlacementKind = "attachment_placement"

func (r *JobRepository) EnsureAttachmentPlacement(ctx context.Context) error {
	return r.ensureMaintenance(ctx, placementSchedule, AttachmentPlacementKind, "* * * * *")
}

// The binding trigger covers drafts, comments, profile pictures and merges.
// Rows from older installations keep their original, flat addresses.
func reconcilePlacement(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass
 AND attname='placement_due' AND NOT attisdropped)`, recordUploads).Scan(&installed); err != nil || installed {
		return err
	}
	_, err := tx.Exec(ctx, `ALTER TABLE `+recordUploads+`
 ADD COLUMN placement_due timestamptz,
 ADD COLUMN move_until timestamptz,
 ADD COLUMN move_token uuid,
 ADD COLUMN alternate_key text NOT NULL DEFAULT '',
 ADD COLUMN retiring boolean NOT NULL DEFAULT false;
 CREATE INDEX ON `+recordUploads+`(placement_due,id) WHERE bound_to IS NOT NULL AND placement_due IS NOT NULL;
 CREATE TABLE `+recordNamespace+`.placement_labels(object_key text PRIMARY KEY, labels jsonb NOT NULL);
 CREATE FUNCTION `+recordNamespace+`.schedule_attachment_placement() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN
  NEW.placement_due:=statement_timestamp();
  RETURN NEW;
 END$$;
 CREATE TRIGGER attachment_placement BEFORE UPDATE OF bound_to ON `+recordUploads+` FOR EACH ROW
 WHEN (NEW.bound_to IS NOT NULL AND OLD.bound_to IS DISTINCT FROM NEW.bound_to AND NEW.meta ? 'blobKey')
 EXECUTE FUNCTION `+recordNamespace+`.schedule_attachment_placement();`)
	return err
}

// Track only settings that affect the path. ACL-only publications should
// neither visit the uploads of every object nor contact a provider.
func scheduleLabelChanges(ctx context.Context, tx pgx.Tx, defs metadata.Definitions) error {
	labels := make(map[string]map[string]json.RawMessage)
	for object, o := range defs.Objects {
		names := map[string]json.RawMessage{"$title": o.Settings["titleField"], "$object": o.Settings["label"]}
		for key, f := range o.Fields {
			if defs.FieldTypes[f.Type].Component == "attachments" {
				names[key] = f.Settings["label"]
			}
		}
		labels[object] = names
	}
	_, err := tx.Exec(ctx, `WITH changed AS (
 INSERT INTO `+recordNamespace+`.placement_labels AS l(object_key,labels)
 SELECT key,value FROM jsonb_each($1::jsonb)
 ON CONFLICT(object_key) DO UPDATE SET labels=excluded.labels WHERE l.labels IS DISTINCT FROM excluded.labels
 RETURNING object_key)
 UPDATE `+recordUploads+` SET placement_due=statement_timestamp()
 WHERE object_key IN (SELECT object_key FROM changed) AND bound_to IS NOT NULL AND meta ? 'blobKey'`, labels)
	return err
}

func settingText(raw json.RawMessage) string {
	var text string
	_ = json.Unmarshal(raw, &text)
	return text
}

func (t *recordTx) scheduleTitleChanges() error {
	var ids []string
	for id, change := range t.history {
		if (change.Action != "update" && change.Action != "restore") || len(change.After.Columns) == 0 {
			continue
		}
		title := settingText(t.defs.Objects[change.Object].Settings["titleField"])
		if next, ok := change.After.Columns[title]; ok && !bytes.Equal(next, change.Before.Columns[title]) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	_, err := t.Exec(t.ctx, `UPDATE `+recordUploads+` SET placement_due=statement_timestamp()
 WHERE bound_to=ANY($1::text[]::uuid[]) AND meta ? 'blobKey'`, ids)
	return err
}
