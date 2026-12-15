package postgres

import (
	"bytes"
	"context"
	"io"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/transfer"
)

// SetRestoreFiles wires the installation's existing upload service before the
// HTTP server starts. An archive cannot select its own storage connection.
func (s *Service) SetRestoreFiles(files *storage.Service) { s.restoreFiles = files }

type archiveFiles struct {
	bindings []transfer.AttachmentBinding
	uploads  []archiveUploads
	reserved []string
}

type archiveUploads struct {
	files []storage.Upload
	image *storage.ImageValue
}

func (t *recordTx) checkArchiveAvatar(plan *transfer.RestorePlan, staged bool) error {
	// Serialize with SetAvatar even when the profile has no previous file.
	if _, err := t.Exec(t.ctx, "SELECT id FROM "+accountUsers+" WHERE id=$1 FOR UPDATE", t.actor.SubjectID); err != nil {
		return err
	}
	var occupied bool
	if err := t.QueryRow(t.ctx, "SELECT EXISTS(SELECT FROM "+recordUploads+" WHERE bound_to=$1 AND field_key=$2)", t.actor.SubjectID, storage.AvatarField).Scan(&occupied); err != nil {
		return err
	}
	if occupied {
		if staged {
			return records.ErrConflict
		}
		plan.AdministratorAvatar = nil
		plan.Warn("legacy_attachment")
	}
	return nil
}

func archiveTarget(binding transfer.AttachmentBinding, file transfer.ArchiveAttachment) storage.Target {
	field := binding.Field
	if binding.Comment != "" {
		field = storage.CommentField
	} else if binding.Image != nil && binding.Ref.Object == "User" {
		field = storage.AvatarField
	}
	return storage.Target{Object: binding.Ref.Object, RecordID: binding.Ref.ID, Field: field, Name: file.Name}
}

// Only run after the entire import, including all target and author checks,
// succeeded in a rolled-back publication. No SQL transaction spans provider I/O.
func (s *Service) stageArchiveFiles(ctx context.Context, p access.Principal, files *archiveFiles) error {
	files.uploads = make([]archiveUploads, len(files.bindings))
	for i, binding := range files.bindings {
		group := &files.uploads[i]
		upload := func(ctx context.Context, u storage.Upload, body io.Reader) (storage.File, error) {
			f, err := s.restoreFiles.UploadPreparedAttachment(ctx, body, func(ctx context.Context, f storage.File) error {
				u.File = f
				files.reserved = append(files.reserved, f.ID)
				return pgx.BeginFunc(ctx, s.sessionPool, func(tx pgx.Tx) error {
					return reserveUploadTx(ctx, tx, p, u)
				})
			})
			if err == nil {
				u.File = f
				group.files = append(group.files, u)
			}
			return f, err
		}
		for j, file := range binding.Files {
			u := storage.Upload{Target: archiveTarget(binding, file)}
			f, err := upload(ctx, u, bytes.NewReader(file.Content))
			if err != nil {
				return err
			}
			if binding.Image != nil {
				save := func(ctx context.Context, variant string, body io.Reader) (storage.File, error) {
					return upload(ctx, storage.Upload{Target: u.Target, Original: f.ID, Variant: variant}, body)
				}
				info, err := s.restoreFiles.RenderUploadImage(ctx, u.Target, file.Content, binding.Image.Crop, f.ID, save)
				if err != nil {
					return err
				}
				group.image = &storage.ImageValue{ID: f.ID, Image: info}
				if binding.Image.Columns != nil {
					binding.Image.Columns[binding.Field] = group.image
				}
			} else if binding.Comment == "" {
				binding.Column[j] = f.ID
			}
		}
	}
	return nil
}

// Do not remove bytes directly. A lost commit response could correspond to
// already published records. Expire only this attempt's unfinished claims
// and leave the durable pin and both destinations to normal upload cleanup.
func (s *Service) expireArchiveFiles(ctx context.Context, p access.Principal, files *archiveFiles) {
	if len(files.reserved) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	// If PostgreSQL is unavailable, the original 24-hour expiry still applies.
	_, _ = s.sessionPool.Exec(ctx, "UPDATE "+recordUploads+` SET expires_at=statement_timestamp()
 WHERE id=ANY($1::text[]::uuid[]) AND owner_id=$2 AND owner_key='' AND NOT ready AND bound_to IS NULL`, files.reserved, p.SubjectID)
}

func (t *recordTx) bindArchiveFiles(files *archiveFiles, service *storage.Service) error {
	bad := transfer.SectionError("legacy_attachment")
	for i, binding := range files.bindings {
		if service == nil {
			return records.ErrUnavailable
		}
		authors := make([]string, len(binding.Files))
		for j, file := range binding.Files {
			if int64(len(file.Content)) > service.UploadLimit() {
				return bad
			}
			target := archiveTarget(binding, file)
			if image, err := t.checkTarget(target); err != nil || image != (binding.Image != nil) {
				return bad
			}
			authors[j] = file.Author
			if binding.Image != nil && files.uploads == nil {
				if _, err := service.RenderUploadImage(t.ctx, target, file.Content, binding.Image.Crop, "", nil); err != nil {
					return bad
				}
			}
		}
		var valid bool
		if err := t.QueryRow(t.ctx, `SELECT NOT EXISTS(SELECT FROM unnest($1::text[]::uuid[]) author
 WHERE NOT EXISTS (SELECT FROM `+accountUsers+` WHERE id=author))`, authors).Scan(&valid); err != nil {
			return err
		}
		if !valid {
			return bad
		}
		if files.uploads == nil {
			continue
		}
		group := files.uploads[i]
		ids := make([]string, len(group.files))
		for j, u := range group.files {
			if err := finishUploadTx(t.ctx, t.Tx, t.actor, u); err != nil {
				return err
			}
			ids[j] = u.File.ID
		}
		var image any
		if group.image != nil {
			if err := setUploadImage(t.ctx, t.Tx, t.actor, *group.image); err != nil {
				return err
			}
			image = group.image
			authors = append(authors, authors[0], authors[0])
		}
		if binding.Comment == "" {
			if err := t.bindFiles(endpoint{binding.Ref, group.files[0].Field}, ids, image, "", "", false); err != nil {
				return err
			}
		} else if err := t.bindCommentUploads(binding.Ref, records.CommentInput{ID: binding.Comment, Attachments: ids}); err != nil {
			return err
		}
		// The importer owns the unbound claim. Restore historical attribution
		// only after binding, when access follows the record and discussion.
		if _, err := t.Exec(t.ctx, `WITH source AS (
 SELECT * FROM unnest($1::text[]::uuid[], $2::text[]::uuid[]) AS u(file_id,author_id)
 ), bound AS (
 UPDATE `+recordUploads+` u SET owner_id=s.author_id FROM source s
 WHERE u.id=s.file_id AND u.bound_to=$3 RETURNING u.id,u.owner_id
 ) UPDATE `+commentUploads+` c SET owner_id=b.owner_id FROM bound b WHERE c.file_id=b.id`, ids, authors, binding.Ref.ID); err != nil {
			return err
		}
	}
	return nil
}
