package storage

import (
	"context"
	"io"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
)

const (
	CommentField = records.CommentAttachmentField
	AvatarField  = "$avatar"
)

// Target is resolved against published metadata. An empty record ID lets an
// unsaved form attach the upload when the server assigns the final identity.
type Target struct {
	Object   string
	Field    string
	RecordID string
	DraftID  string
	Name     string
}

// RelationSource identifies the saved field through which a thumbnail is displayed.
type RelationSource struct {
	Object   string
	RecordID string
	Field    string
}

type ImageValue struct {
	ID    string    `json:"id"`
	Image ImageInfo `json:"image"`
}

type Attachment struct {
	ID        string      `json:"id"`
	Name      string      `json:"name"`
	Size      int64       `json:"size"`
	SHA256    string      `json:"sha256"`
	ExpiresAt *time.Time  `json:"expiresAt,omitempty"`
	Value     *ImageValue `json:"value,omitempty"`
}

type Upload struct {
	Target
	File              File
	Original, Variant string
}

// Claims owns staged and bound identities. The transfer service never accepts
// a provider key, storage destination or record identity from file content.
type Claims interface {
	CheckTarget(context.Context, access.Principal, Target) (bool, error)
	ReserveUpload(context.Context, access.Principal, Upload) error
	FinishUpload(context.Context, access.Principal, Upload) error
	SetImage(context.Context, access.Principal, ImageValue) error
	Attachment(context.Context, access.Principal, string) (Attachment, Target, error)
	CheckRelationAvatar(context.Context, access.Principal, string, RelationSource) error
	DiscardUpload(context.Context, access.Principal, string) error
	ManagedUpload(context.Context, string) (bool, error)
	SetAvatar(context.Context, access.Principal, *ImageValue) error
	Avatar(context.Context, access.Principal, string) (*ImageValue, error)
}

type Attachments struct {
	Files  *Service
	Claims Claims
}

func (a Attachments) stage(ctx context.Context, p access.Principal, u Upload, body io.Reader, preview *renderedImage) (File, error) {
	files := a.Files
	if preview != nil {
		files = files.WithUploadLimit(min(files.UploadLimit(), maxImageBytes))
	}
	f, err := files.upload(ctx, Files, body, true, func(ctx context.Context, f File, path string) error {
		if preview != nil {
			if err := preview.prepare(ctx, u.Target, path); err != nil {
				return err
			}
		}
		u.File = f
		return a.Claims.ReserveUpload(ctx, p, u)
	})
	if err != nil {
		return File{}, err
	}
	u.File = f
	return f, a.Claims.FinishUpload(ctx, p, u)
}

func (a Attachments) Stage(ctx context.Context, p access.Principal, target Target, body io.Reader) (Attachment, error) {
	image, err := a.Claims.CheckTarget(ctx, p, target)
	if err != nil {
		return Attachment{}, err
	}
	// Validate the record image before reserving or transferring the original.
	// Keep just the two rendered PNGs while the immutable original is saved.
	var preview *renderedImage
	if image && target.Field != AvatarField {
		preview = &renderedImage{}
	}
	f, err := a.stage(ctx, p, Upload{Target: target}, body, preview)
	if err != nil {
		return Attachment{}, err
	}
	out, _, err := a.Claims.Attachment(ctx, p, f.ID)
	if err == nil && image {
		return a.render(ctx, p, target, out, nil, preview)
	}
	return out, err
}

func (a Attachments) Recrop(ctx context.Context, p access.Principal, id string, crop ImageCrop) (Attachment, error) {
	out, target, err := a.Claims.Attachment(ctx, p, id)
	if err != nil {
		return Attachment{}, err
	}
	image, err := a.Claims.CheckTarget(ctx, p, target)
	if err != nil {
		return Attachment{}, err
	}
	if !image || out.Value == nil {
		return Attachment{}, ErrInvalid
	}
	return a.render(ctx, p, target, out, &crop, nil)
}

func (a Attachments) render(ctx context.Context, p access.Principal, target Target, out Attachment, crop *ImageCrop, preview *renderedImage) (Attachment, error) {
	save := func(ctx context.Context, variant string, body io.Reader) (File, error) {
		return a.stage(ctx, p, Upload{Target: target, Original: out.ID, Variant: variant}, body, nil)
	}
	var info ImageInfo
	var err error
	if preview != nil {
		info, err = preview.save(ctx, out.ID, save)
	} else {
		info, err = a.Files.RenderImage(ctx, out.ID, target, crop, save)
	}
	if err != nil {
		return Attachment{}, err
	}
	value := ImageValue{ID: out.ID, Image: info}
	if err = a.Claims.SetImage(ctx, p, value); err != nil {
		return Attachment{}, err
	}
	out.Value = &value
	return out, nil
}
