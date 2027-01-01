package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
)

var _ storage.Claims = (*RecordRepository)(nil)

func (t *recordTx) fileGrant(op string) error {
	action, scope, ok := storage.TransferPermission(storage.Files, op)
	if !ok {
		return records.ErrInvalid
	}
	if t.actor.KeyID == "" {
		// Record reads already hold the human identity lock. Reuse their
		// membership until a role or group change clears the transaction cache.
		if op == "read" && len(t.permissions) > 0 && t.membership != nil {
			if t.cat.AllowsResource("files", storage.Files, action, *t.membership) {
				return nil
			}
			return records.ErrForbidden
		}
		scope = ""
	}
	allowed, err := checkResource(t.ctx, t.Tx, t.cat, t.actor, "files", storage.Files, action, scope)
	if err != nil {
		return err
	}
	if !allowed {
		return records.ErrForbidden
	}
	return nil
}

func (t *recordTx) checkTarget(v storage.Target) (bool, error) {
	if v.Name == "" || len(v.Name) > 255 || !utf8.ValidString(v.Name) || strings.ContainsAny(v.Name, "/\\") || strings.IndexFunc(v.Name, unicode.IsControl) >= 0 || v.RecordID != "" && !records.ValidID(v.RecordID) {
		return false, records.ErrInvalid
	}
	if err := t.fileGrant("write"); err != nil {
		return false, err
	}
	if err := t.fileGrant("read"); err != nil {
		return false, err
	}
	ref := records.Ref{Object: v.Object, ID: v.RecordID}
	switch v.Field {
	case storage.AvatarField:
		if t.actor.KeyID != "" || ref.Object != "User" || ref.ID != t.actor.SubjectID {
			return false, records.ErrForbidden
		}
		return true, nil
	case storage.CommentField:
		if t.actor.KeyID != "" {
			return false, records.ErrForbidden
		}
		if err := t.discussionAccess(ref); err != nil {
			return false, err
		}
		if err := t.checkAccess(ref, "comment", nil); err != nil {
			return false, err
		}
		return false, t.checkAccess(ref, "attach", nil)
	}
	_, kind, ok := t.cat.RecordField(v.Object, v.Field)
	if !ok || (kind.Component != "attachments" && kind.Component != "image" && kind.Component != "rich_text") {
		return false, records.ErrInvalid
	}
	newRecord := ref.ID == ""
	if !records.WritableField(t.cat, t.actor, v.Object, v.Field, newRecord) || !records.ReadableField(t.cat, t.actor, v.Object, v.Field) {
		return false, records.ErrForbidden
	}
	if newRecord {
		if err := t.allow(ref.Object, "attach"); err != nil {
			return false, err
		}
		if err := t.allow(ref.Object, "create"); err != nil {
			return false, err
		}
		if err := t.allow(ref.Object, "read"); err != nil {
			return false, err
		}
		// Every new row will belong to its creator. Check both the field and
		// its value attribute before accepting bytes for a draft or API create.
		d := t.decisions[ref.Object]
		const created = metadata.ScopeAll | metadata.ScopeOwn
		if !d.PermitsValue("read", created, v.Field, v.Field) || !d.PermitsValue("create", created, v.Field, v.Field) {
			return false, records.ErrForbidden
		}
	} else {
		if err := t.readableTarget(ref); err != nil {
			return false, err
		}
		if err := t.checkAccess(ref, "attach", nil); err != nil {
			return false, err
		}
		if err := t.checkAccess(ref, "update", []string{v.Field}); err != nil {
			return false, err
		}
	}
	return kind.Component == "image", nil
}

func (r *RecordRepository) CheckTarget(ctx context.Context, p access.Principal, v storage.Target) (bool, error) {
	if v.DraftID != "" {
		if p.KeyID != "" || v.RecordID != "" || !records.ValidID(v.DraftID) || strings.HasPrefix(v.Field, "$") {
			return false, records.ErrInvalid
		}
		if r.draftExpiry == nil {
			return false, records.ErrUnavailable
		}
		at, err := r.draftExpiry(ctx, drafts.ForPrincipal(p).Scope(), records.Ref{Object: v.Object, ID: v.DraftID})
		if err != nil {
			return false, err
		}
		if at.IsZero() {
			return false, records.ErrNotFound
		}
	}
	var image bool
	err := r.run(ctx, p, func(t *recordTx) error {
		var err error
		image, err = t.checkTarget(v)
		return err
	})
	return image, err
}

func (r *RecordRepository) ReserveUpload(ctx context.Context, p access.Principal, u storage.Upload) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if _, err := t.checkTarget(u.Target); err != nil {
			return err
		}
		return reserveUploadTx(ctx, t.Tx, p, u)
	})
}

func reserveUploadTx(ctx context.Context, tx pgx.Tx, p access.Principal, u storage.Upload) error {
	if _, err := tx.Exec(ctx, `INSERT INTO `+recordUploads+`(id,owner_id,owner_key,object_key,field_key,requested_id,file_name,variant,original,meta,draft_id)
 VALUES ($1,$2,$3,$4,$5,NULLIF($6,'')::uuid,$7,$8,NULLIF($9,'')::uuid,$10,NULLIF($11,'')::uuid)`, u.File.ID, p.SubjectID, p.KeyID, u.Object, u.Field, u.RecordID, u.Name, u.Variant, u.Original, u.File, u.DraftID); err != nil {
		return err
	}
	return pinUpload(ctx, tx, u.File)
}

func (r *RecordRepository) FinishUpload(ctx context.Context, p access.Principal, u storage.Upload) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if _, err := t.checkTarget(u.Target); err != nil {
			return err
		}
		return finishUploadTx(ctx, t.Tx, p, u)
	})
}

func finishUploadTx(ctx context.Context, tx pgx.Tx, p access.Principal, u storage.Upload) error {
	tag, err := tx.Exec(ctx, `UPDATE `+recordUploads+` SET ready=true,meta=$2 WHERE id=$1 AND NOT deleting AND expires_at>statement_timestamp() AND owner_id=$3 AND owner_key=$4 AND NOT ready`, u.File.ID, u.File, p.SubjectID, p.KeyID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return records.ErrConflict
	}
	if u.Field == storage.CommentField {
		_, err = tx.Exec(ctx, "INSERT INTO "+commentUploads+"(file_id,record_id,owner_id) VALUES($1,$2,$3)", u.File.ID, u.RecordID, p.SubjectID)
	}
	return err
}

// Preserve independent crops of the same original in different tabs. The
// preview file identifies the exact receipt that can be consumed on save.
func (r *RecordRepository) SetImage(ctx context.Context, p access.Principal, v storage.ImageValue) error {
	return setUploadImage(ctx, r.pool, p, v)
}

func setUploadImage(ctx context.Context, conn pgConnection, p access.Principal, v storage.ImageValue) error {
	tag, err := conn.Exec(ctx, `UPDATE `+recordUploads+` SET image=$1 WHERE id=$2 AND original=$3 AND owner_id=$4 AND owner_key=$5
 AND variant='preview' AND ready AND NOT deleting AND expires_at>statement_timestamp()`, v, v.Image.Preview.ID, v.ID, p.SubjectID, p.KeyID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return records.ErrConflict
	}
	return nil
}

func (r *RecordRepository) ManagedUpload(ctx context.Context, id string) (bool, error) {
	var found bool
	err := r.pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+recordUploads+" WHERE id=$1)", id).Scan(&found)
	return found, err
}

// CheckRelationAvatar reuses the visible relation projection. A label can
// include the small avatar even when the actor cannot open the target record.
func (r *RecordRepository) CheckRelationAvatar(ctx context.Context, p access.Principal, id string, source storage.RelationSource) error {
	if !records.ValidID(id) || !records.ValidID(source.RecordID) {
		return records.ErrInvalid
	}
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.fileGrant("read"); err != nil {
			return err
		}
		if err := t.allow(source.Object, "read"); err != nil {
			return err
		}
		if _, ok := t.cat.RelationBinding(source.Object, source.Field); !ok {
			return records.ErrNotFound
		}

		plan := t.baseSelection(source.Object)
		allowed := true // The download check above already verified file read access.
		plan.filesReadable = &allowed
		plan.from += " AND o.id=" + addArg(&plan.args, source.RecordID) + "::uuid"
		plan.fields = map[string]bool{source.Field: true}
		plan.skipHints = true
		rows, err := t.loadSelection(source.Object, &plan, false)
		if err != nil {
			return err
		}
		if len(rows) != 1 || !projectsRelationAvatar(rows[0], source.Field, id) {
			return records.ErrNotFound
		}

		var active bool
		err = t.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+recordUploads+` WHERE id=$1
			AND ready AND NOT deleting AND bound_to IS NOT NULL AND variant='small' AND original IS NOT NULL)`, id).Scan(&active)
		if err != nil {
			return err
		}
		if !active {
			return records.ErrNotFound
		}
		return nil
	})
}

func projectsRelationAvatar(row records.Row, field, id string) bool {
	if v := row.RelationAccess[field].Avatar; v != nil && v.ID == id {
		return true
	}
	items, _ := row.Values[field].([]any)
	for _, value := range items {
		item, _ := value.(map[string]any)
		if v, _ := item["avatar"].(map[string]any); v["id"] == id {
			return true
		}
	}
	return false
}

func (r *RecordRepository) Attachment(ctx context.Context, p access.Principal, id string) (storage.Attachment, storage.Target, error) {
	var v storage.Attachment
	var target storage.Target
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.fileGrant("read"); err != nil {
			return err
		}
		var bound, variant string
		var f storage.File
		err := t.QueryRow(ctx, `SELECT object_key,field_key,coalesce(bound_to::text,requested_id::text,''),file_name,meta,expires_at,coalesce(bound_to::text,''),variant,coalesce(draft_id::text,'')
 FROM `+recordUploads+` WHERE id=$1 AND ready AND NOT deleting AND
 (bound_to IS NOT NULL OR (owner_id=$2 AND owner_key=$3 AND (draft_id IS NOT NULL OR expires_at>statement_timestamp())))`, id, p.SubjectID, p.KeyID).Scan(&target.Object, &target.Field, &target.RecordID, &target.Name, &f, &v.ExpiresAt, &bound, &variant, &target.DraftID)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrNotFound
		}
		if err != nil {
			return err
		}
		// A staged receipt can outlive the field's visibility. It has no
		// bound record whose projection could enforce the current metadata.
		if bound == "" && target.Field != storage.AvatarField && target.Field != storage.CommentField &&
			!records.ReadableField(t.cat, p, target.Object, target.Field) {
			return records.ErrNotFound
		}
		v.ID, v.Name, v.Size, v.SHA256 = id, target.Name, f.Size, f.SHA256
		if bound != "" {
			ref := records.Ref{Object: target.Object, ID: bound}
			switch target.Field {
			case storage.CommentField:
				if p.KeyID != "" {
					return records.ErrForbidden
				}
				return t.discussionAccess(ref)
			case storage.AvatarField:
				if p.KeyID != "" {
					return records.ErrForbidden
				}
				if p.SubjectID != bound {
					return t.readableTarget(ref)
				}
			default:
				if err = t.readableTarget(ref); err != nil {
					return err
				}
				// Reuse the authorized projection, including attribute and transport grants.
				row, err := t.read(ref)
				if err != nil {
					return err
				}
				if !t.includesUpload(target.Field, id, row) {
					return records.ErrNotFound
				}
			}
		}
		if variant == "" {
			var image []byte
			err = t.QueryRow(ctx, `SELECT image FROM `+recordUploads+` WHERE original=$1 AND image IS NOT NULL AND ready AND NOT deleting
 AND (bound_to=NULLIF($2,'')::uuid OR (bound_to IS NULL AND (draft_id IS NOT NULL OR expires_at>statement_timestamp()) AND owner_id=$3 AND owner_key=$4))
 ORDER BY bound_to NULLS LAST,expires_at DESC LIMIT 1`, id, bound, p.SubjectID, p.KeyID).Scan(&image)
			if err == nil {
				return json.Unmarshal(image, &v.Value)
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return storage.Attachment{}, storage.Target{}, err
	}
	// A draft may have been refreshed since the SQL cleanup deadline or
	// expired early. Ask Redis after releasing the DB connection. Reading
	// an attachment must never extend the lifetime of a form.
	if target.DraftID != "" {
		if r.draftExpiry == nil {
			return storage.Attachment{}, storage.Target{}, records.ErrUnavailable
		}
		at, e := r.draftExpiry(ctx, drafts.ForPrincipal(p).Scope(), records.Ref{Object: target.Object, ID: target.DraftID})
		if e != nil {
			return storage.Attachment{}, storage.Target{}, e
		}
		if at.IsZero() {
			return storage.Attachment{}, storage.Target{}, records.ErrNotFound
		}
		v.ExpiresAt = &at
	}
	return v, target, nil
}

func (r *RecordRepository) DiscardUpload(ctx context.Context, p access.Principal, id string) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.fileGrant("write"); err != nil {
			return err
		}
		var discarded bool
		err := t.QueryRow(ctx, `WITH expired AS (UPDATE `+recordUploads+` SET expires_at=statement_timestamp(),draft_id=NULL WHERE (id=$1 OR original=$1) AND EXISTS(SELECT FROM `+recordUploads+` WHERE id=$1 AND bound_to IS NULL AND owner_id=$2 AND owner_key=$3) AND bound_to IS NULL AND owner_id=$2 AND owner_key=$3 AND NOT deleting RETURNING id)
 SELECT EXISTS(SELECT FROM expired WHERE id=$1)`, id, p.SubjectID, p.KeyID).Scan(&discarded)
		if err != nil {
			return err
		}
		if !discarded {
			return records.ErrNotFound
		}
		return nil
	})
}
