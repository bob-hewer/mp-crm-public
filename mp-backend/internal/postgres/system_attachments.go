package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/document"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/transfer"
)

func (s *systemSnapshot) collectFiles(ctx context.Context, files *storage.Service) error {
	if len(s.Tables[recordUploads]) == 0 {
		return nil
	}
	if files == nil {
		return systemError("attachment")
	}
	s.Files = map[string][]byte{}
	left := int64(maxSystemPlaintext)
	for _, row := range s.Tables[recordUploads] {
		id := row.text("id")
		f, stream, err := files.Download(ctx, storage.Files, id)
		if err != nil {
			return systemError("attachment")
		}
		content, err := io.ReadAll(io.LimitReader(stream, left+1))
		closeErr := stream.Close()
		left -= int64(len(content))
		if left < 0 {
			return systemError("size")
		}
		if err != nil || closeErr != nil || f.SHA256 != row.text("sha256") || int64(len(content)) != f.Size {
			return systemError("attachment")
		}
		s.Files[id] = content
	}
	return nil
}

func (s systemSnapshot) checkFiles(ctx context.Context, files *storage.Service) error {
	if len(s.Tables[recordUploads]) != len(s.Files) {
		return systemError("attachment")
	}
	if len(s.Files) == 0 {
		return nil
	}
	if files == nil {
		return systemError("attachment")
	}
	status, err := files.Status(ctx, storage.Files)
	if err != nil || len(status) != 1 || !(status[0].Primary != nil && status[0].Primary.Reachable || status[0].Replica != nil && status[0].Replica.Reachable) {
		return systemError("attachment")
	}
	for _, row := range s.Tables[recordUploads] {
		id, name := row.text("id"), row.text("file_name")
		data, ok := s.Files[id]
		if int64(len(data)) > files.UploadLimit() {
			return &records.FieldError{Path: "/package/archive", Code: "system_file_size", Params: map[string]any{"uploadLimit": files.UploadLimit()}}
		}
		var size int64
		if !ok || !records.ValidID(id) || json.Unmarshal(row["size"], &size) != nil || int64(len(data)) != size || row.text("sha256") != fmt.Sprintf("%x", sha256.Sum256(data)) || name == "" || len(name) > 255 || strings.ContainsAny(name, "/\\") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
			return systemError("attachment")
		}
	}
	return nil
}

// Only the local claim and verified download can authorize reuse. In
// particular, an archive cannot adopt a known raw file or retarget a claim.
func (r *RecordRepository) stageSystemFiles(ctx context.Context, p access.Principal, data systemSnapshot, choices transfer.Choices, claims *archiveFiles) error {
	files := r.system.restoreFiles
	for _, row := range data.Tables[recordUploads] {
		if choices.Keep(systemOwners(nil).setting(recordUploads, row).path()) {
			continue
		}
		id := row.text("id")
		var managed, occupied bool
		if err := r.pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+recordUploads+` WHERE id=$1 AND NOT deleting AND meta->>'sha256'=$2 AND (bound_to IS NOT NULL OR NOT ready)),EXISTS(SELECT FROM mpcrm_filestore.files WHERE id=$1)`, id, row.text("sha256")).Scan(&managed, &occupied); err != nil {
			return err
		}
		if occupied {
			if !managed {
				return systemError("attachment")
			}
			f, body, err := files.Download(ctx, storage.Files, id)
			if err != nil {
				return systemError("attachment")
			}
			if body.Close() != nil || f.SHA256 != row.text("sha256") {
				return systemError("attachment")
			}
			continue
		}
		_, err := files.RestoreAttachment(ctx, id, bytes.NewReader(data.Files[id]), func(ctx context.Context, f storage.File) error {
			u := storage.Upload{File: f, Target: storage.Target{Object: row.text("object_key"), Field: row.text("field_key"), RecordID: row.text("bound_to"), Name: row.text("file_name")}}
			return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
				if err := lockAdministrator(ctx, tx, p, records.ErrForbidden); err != nil {
					return err
				}
				if err := reserveUploadTx(ctx, tx, p, u); err != nil {
					return err
				}
				claims.reserved = append(claims.reserved, id)
				return nil
			})
		})
		if err != nil {
			return systemError("attachment")
		}
	}
	return nil
}

func bindSystemFiles(ctx context.Context, tx pgx.Tx, c *metadata.Catalog, data systemSnapshot, apply bool) error {
	identities := rowsByID(data.Tables[systemIdentityTable])
	uploads := rowsByID(data.Tables[recordUploads])
	if len(uploads) != len(data.Tables[recordUploads]) || !data.matchSystemFiles(c, uploads) {
		return systemError("attachment")
	}
	for _, row := range data.Tables[commentUploads] {
		attachment := uploads[row.text("file_id")]
		if attachment.text("field_key") != storage.CommentField || attachment.text("bound_to") != row.text("record_id") {
			return systemError("attachment")
		}
	}
	for id, row := range uploads {
		target, field, object, owner := row.text("bound_to"), row.text("field_key"), row.text("object_key"), row.text("owner_id")
		if identities[target].text("object_key") != object || identities[owner].text("object_key") != "User" {
			return systemError("attachment")
		}
		if field == storage.AvatarField {
			if object != "User" {
				return systemError("attachment")
			}
		} else if field != storage.CommentField {
			_, kind, ok := c.RecordField(object, field)
			if !ok || kind.Component != "attachments" && kind.Component != "image" && kind.Component != "rich_text" {
				return systemError("attachment")
			}
		}
		if original := row.text("original"); original != "" && uploads[original].text("bound_to") != target {
			return systemError("attachment")
		}
		if !apply {
			continue
		}
		tag, err := tx.Exec(ctx, `UPDATE `+recordUploads+` u SET owner_id=$2,owner_key='',object_key=$3,field_key=$4,bound_to=$5,
 requested_id=$5,draft_id=NULL,file_name=$6,variant=$7,original=NULLIF($8,'')::uuid,image=NULLIF($9::jsonb,'null'::jsonb),ready=true,expires_at=NULL,
 meta=jsonb_set(jsonb_set(u.meta,'{primaryReady}',to_jsonb(f.primary_ready)),'{replicaReady}',to_jsonb(f.replica_ready))
 FROM mpcrm_filestore.files f WHERE u.id=$1 AND f.id=u.id AND f.purpose='files' AND f.sha256=$10 AND u.meta->>'sha256'=f.sha256 AND NOT u.deleting AND u.cleanup_token IS NULL`, id, owner, object, field, target, row.text("file_name"), row.text("variant"), row.text("original"), row["image"], row.text("sha256"))
		if err != nil || tag.RowsAffected() != 1 {
			return systemError("attachment")
		}
	}
	return nil
}

// A record field and its claims must describe exactly the same file set.
// Images own both variants. Preview checks this before staging any bytes.
func (data systemSnapshot) matchSystemFiles(c *metadata.Catalog, uploads map[string]systemRow) bool {
	used := map[string]bool{}
	check := func(object, target, field, id, variant, original string) bool {
		row := uploads[id]
		if used[id] || row.text("object_key") != object || row.text("field_key") != field ||
			row.text("bound_to") != target || row.text("variant") != variant || row.text("original") != original {
			return false
		}
		used[id] = true
		return true
	}
	// The archive hides fields from record editors but retains their stored
	// values and uploads. Validate claims against the physical definitions.
	definitions := c.Definitions()
	for object, definition := range definitions.Objects {
		for field, descriptor := range definition.Fields {
			kind := definitions.FieldTypes[descriptor.Type]
			if kind.Component != "attachments" && kind.Component != "image" && kind.Component != "rich_text" {
				continue
			}
			for _, record := range data.Tables[systemObject(object)] {
				value := record[schema.AttributeColumn(field)]
				if len(value) == 0 || string(value) == "null" {
					continue
				}
				target := record.text("id")
				if kind.Component == "attachments" || kind.Component == "rich_text" {
					var ids []string
					if kind.Component == "rich_text" {
						var raw any
						if json.Unmarshal(value, &raw) != nil {
							return false
						}
						// Preserve legacy documents that predate version validation.
						// An invalid value cannot authorize any claims.
						doc, _ := document.Parse(raw)
						ids = doc.FileIDs()
					} else if json.Unmarshal(value, &ids) != nil {
						return false
					}
					for _, id := range ids {
						if !check(object, target, field, id, "", "") {
							return false
						}
					}
					continue
				}
				var v storage.ImageValue
				if json.Unmarshal(value, &v) != nil || !check(object, target, field, v.ID, "", "") ||
					!check(object, target, field, v.Image.Small.ID, "small", v.ID) ||
					!check(object, target, field, v.Image.Preview.ID, "preview", v.ID) ||
					!bytes.Equal(uploads[v.Image.Preview.ID]["image"], value) {
					return false
				}
			}
		}
	}
	for _, comment := range data.Tables[commentUploads] {
		used[comment.text("file_id")] = true
	}
	for id, row := range uploads {
		if !used[id] && row.text("field_key") != storage.AvatarField {
			return false
		}
	}
	return true
}
