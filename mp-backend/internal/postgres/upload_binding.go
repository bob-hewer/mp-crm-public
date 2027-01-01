package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
)

// Preview and final write use the same receipt checks. Only the record
// transaction may promote staged uploads, move them in a merge or detach them.
func (g *recordGraph) bindFiles(preview bool) error {
	for _, id := range sortedKeys(g.nodes) {
		n := g.nodes[id]
		for key, value := range n.data.Columns {
			_, kind, ok := g.t.cat.RecordField(n.ref.Object, key)
			if !ok {
				continue
			}
			var ids []string
			var image any
			switch kind.Component {
			case "rich_text":
				if value != nil {
					doc, err := document.Parse(value)
					if err != nil {
						return fieldIssue(endpoint{n.ref, key}, "invalid_document")
					}
					ids = doc.FileIDs()
				}
				// Plain descriptions require no file grants. Clearing a document
				// with bound media must still check grants and release all claims.
				if len(ids) == 0 {
					if n.create {
						continue
					}
					var bound bool
					if err := g.t.QueryRow(g.t.ctx, "SELECT EXISTS(SELECT FROM "+recordUploads+" WHERE bound_to=$1 AND field_key=$2)", n.ref.ID, key).Scan(&bound); err != nil {
						return err
					}
					if !bound {
						continue
					}
				}
			case "attachments":
				if list, ok := value.([]any); ok {
					for _, x := range list {
						id, _ := x.(string)
						ids = append(ids, id)
					}
				} else if value != nil {
					return fieldIssue(endpoint{n.ref, key}, "invalid_attachment")
				}
			case "image":
				if value != nil {
					raw, err := json.Marshal(value)
					var v storage.ImageValue
					if err != nil || json.Unmarshal(raw, &v) != nil {
						return fieldIssue(endpoint{n.ref, key}, "invalid_image")
					}
					ids = imageIDs(&v)
					image = value
				}
			default:
				continue
			}
			if err := g.t.fileGrant("write"); err != nil {
				return err
			}
			if err := g.t.fileGrant("read"); err != nil {
				return err
			}
			// A new draft has no saved row for owner/group checks. Check the
			// final scope after graph links have been written on actual save.
			if len(ids) != 0 {
				var err error
				if preview && n.create {
					err = g.t.allow(n.ref.Object, "attach")
				} else {
					err = g.t.checkAccess(n.ref, "attach", nil)
				}
				if err != nil {
					return err
				}
			}
			var from string
			if g.merge != nil && g.root == n.ref {
				from = g.merge.source.ID
			}
			var draft string
			if n.create && n.ref == g.root && (preview || g.t.replayKey == draftReceiptKey("", g.root.ID)) {
				draft = g.root.ID
			}
			if err := g.t.bindFiles(endpoint{n.ref, key}, ids, image, from, draft, preview); err != nil {
				return err
			}
		}
	}
	return nil
}

func imageIDs(v *storage.ImageValue) []string {
	if v == nil {
		return nil
	}
	return []string{v.ID, v.Image.Small.ID, v.Image.Preview.ID}
}

func (t *recordTx) bindFiles(ep endpoint, ids []string, image any, from, draft string, preview bool) error {
	if ids == nil {
		ids = []string{}
	}
	for _, id := range ids {
		if !records.ValidID(id) {
			return fieldIssue(ep, "invalid_attachment")
		}
	}
	// The target may keep its current claims or take a selected source field
	// from this merge. Every other ID must belong to this caller and field.
	if len(ids) > 0 {
		var ok bool
		err := t.QueryRow(t.ctx, `SELECT count(*)=cardinality($1::text[]) FROM `+recordUploads+`
 WHERE id=ANY($1::text[]::uuid[]) AND object_key=$2 AND field_key=$3 AND ready AND NOT deleting
 AND (bound_to=$4 OR bound_to=nullif($5,'')::uuid OR
 (bound_to IS NULL AND ((draft_id IS NULL AND expires_at>statement_timestamp()) OR draft_id=NULLIF($9,'')::uuid) AND owner_id=$6 AND owner_key=$7 AND (requested_id IS NULL OR requested_id=$4)))
 AND CASE WHEN $8::jsonb IS NULL THEN variant='' ELSE
 (id=($1::text[])[1]::uuid AND variant='') OR
 (original=($1::text[])[1]::uuid AND
 ((id=($1::text[])[2]::uuid AND variant='small') OR (id=($1::text[])[3]::uuid AND variant='preview' AND image=$8::jsonb)))
 END`, ids, ep.anchor.Object, ep.field, ep.anchor.ID, from, t.actor.SubjectID, t.actor.KeyID, image, draft).Scan(&ok)
		if err != nil {
			return err
		}
		if !ok {
			return fieldIssue(ep, "invalid_attachment")
		}
	}
	if preview {
		return nil
	}
	if _, err := t.Exec(t.ctx, `UPDATE `+recordUploads+` SET bound_to=NULL WHERE bound_to=$1 AND field_key=$2 AND NOT(id=ANY($3::text[]::uuid[]))`, ep.anchor.ID, ep.field, ids); err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	// The serializable snapshot above must survive this update. A concurrent
	// bind or cleanup makes the complete graph retry with a fresh snapshot.
	tag, err := t.Exec(t.ctx, `UPDATE `+recordUploads+` SET bound_to=$1,expires_at=NULL,draft_id=NULL WHERE id=ANY($2::text[]::uuid[]) AND NOT deleting`, ep.anchor.ID, ids)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != int64(len(ids)) {
		return fieldIssue(ep, "invalid_attachment")
	}
	return nil
}

func (r *RecordRepository) SetAvatar(ctx context.Context, p access.Principal, v *storage.ImageValue) error {
	if _, ok := humanPrincipal(p); !ok {
		return access.ErrInvalidCredential
	}
	return r.runMutation(ctx, p, "User", func(t *recordTx) error {
		if err := t.fileGrant("write"); err != nil {
			return err
		}
		if err := t.fileGrant("read"); err != nil {
			return err
		}
		// Lock even for a first avatar, when there are no existing file rows.
		if _, err := t.Exec(ctx, "SELECT id FROM "+accountUsers+" WHERE id=$1 FOR UPDATE", p.SubjectID); err != nil {
			return err
		}
		var image any
		if v != nil {
			image = v
		}
		return t.bindFiles(endpoint{records.Ref{Object: "User", ID: p.SubjectID}, storage.AvatarField}, imageIDs(v), image, "", "", false)
	})
}

func (r *RecordRepository) Avatar(ctx context.Context, p access.Principal, id string) (*storage.ImageValue, error) {
	if _, ok := humanPrincipal(p); !ok {
		return nil, access.ErrInvalidCredential
	}
	var out *storage.ImageValue
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.fileGrant("read"); err != nil {
			return err
		}
		if id != p.SubjectID {
			if err := t.readableTarget(records.Ref{Object: "User", ID: id}); err != nil {
				return err
			}
		}
		err := t.QueryRow(ctx, `SELECT image FROM `+recordUploads+` WHERE bound_to=$1 AND field_key=$2 AND variant='preview' AND ready AND NOT deleting`, id, storage.AvatarField).Scan(&out)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return err
	})
	return out, err
}

func (t *recordTx) includesUpload(field, id string, row records.Row) bool {
	switch raw := row.Values[field].(type) {
	case []any:
		return slices.Contains(raw, any(id))
	case map[string]any:
		if _, ok := raw["schemaVersion"]; ok {
			doc, err := document.Parse(raw)
			return err == nil && slices.Contains(doc.FileIDs(), id)
		}
		b, _ := json.Marshal(raw)
		var v storage.ImageValue
		return json.Unmarshal(b, &v) == nil && slices.Contains(imageIDs(&v), id)
	}
	return false
}

func (t *recordTx) bindCommentFiles(ref records.Ref, ids []string) error {
	tag, err := t.Exec(t.ctx, `UPDATE `+recordUploads+` SET bound_to=$1,expires_at=NULL
 WHERE id=ANY($2::text[]::uuid[]) AND field_key=$3 AND object_key=$4 AND requested_id=$1
 AND owner_id=$5 AND owner_key='' AND ready AND NOT deleting AND expires_at>statement_timestamp()`,
		ref.ID, ids, storage.CommentField, ref.Object, t.actor.SubjectID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != int64(len(ids)) {
		return records.ErrNotFound
	}
	return nil
}
