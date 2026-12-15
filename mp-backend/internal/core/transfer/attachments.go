package transfer

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"image"
	"maps"
	"math"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
)

// ArchiveAttachment describes the original only. Storage destinations and
// provider keys are always selected by the receiving installation.
type ArchiveAttachment struct {
	Author  string
	Name    string
	Content []byte
}

// An attachment belongs to one field or one posted comment. For a field,
// Column is the decoded collection whose source IDs must be replaced with
// fresh receipts before publishing the rows.
type AttachmentBinding struct {
	Ref            records.Ref
	Field, Comment string
	Column         []any
	Files          []ArchiveAttachment
	Image          *ArchiveImage
}

// A profile avatar has no record column. Record images replace the source
// JSON with the original and the two native rendition receipts.
type ArchiveImage struct {
	Columns map[string]any
	Crop    storage.ImageCrop
}

func imageSources(value any) ([]any, error) {
	raw, _ := value.(map[string]any)
	variants := property(raw, "variants")
	if !entityKeys(raw, "original", "variants", "crop") || !entityKeys(variants, "64", "128", "256", "1024") {
		return nil, SectionError("legacy_attachment")
	}
	return []any{raw["original"], variants["64"], variants["128"], variants["256"], variants["1024"]}, nil
}

// V1 normalized both axes against the longer side, even for portrait
// originals. Round once and keep a crop touching the edge inside the raster.
func imageCrop(value any, data []byte) (storage.ImageCrop, error) {
	var out storage.ImageCrop
	bad := SectionError("legacy_attachment")
	raw := property(value, "crop")
	if !entityKeys(raw, "x", "y", "size") || len(raw) != 3 || raw["x"] == nil || raw["y"] == nil || raw["size"] == nil {
		return out, bad
	}
	var v struct{ X, Y, Size float64 }
	if json.Unmarshal(entityJSON(raw), &v) != nil || v.Size <= 0 || v.Size > 1 || v.X < 0 || v.Y < 0 {
		return out, bad
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width < 1 || cfg.Height < 1 {
		return out, bad
	}
	scale := float64(max(cfg.Width, cfg.Height))
	if v.X+v.Size > float64(cfg.Width)/scale+0.000001 || v.Y+v.Size > float64(cfg.Height)/scale+0.000001 {
		return out, bad
	}
	side := max(1, int(math.Round(scale*v.Size)))
	out.Width, out.Height = side, side
	out.X = min(cfg.Width-side, int(math.Round(v.X*scale)))
	out.Y = min(cfg.Height-side, int(math.Round(v.Y*scale)))
	return out, nil
}

type sourceAttachment struct {
	ID       string  `json:"id"`
	Object   string  `json:"object_id"`
	Record   string  `json:"record_id"`
	Field    *string `json:"field_key"`
	Author   string  `json:"author_id"`
	Name     string  `json:"filename"`
	Size     *int64  `json:"size"`
	Checksum string  `json:"checksum"`
	Content  *string `json:"content"`
}

func (f sourceAttachment) belongsTo(b *AttachmentBinding) bool {
	if DestinationObject(f.Object) != b.Ref.Object || f.Record != b.Ref.ID {
		return false
	}
	if b.Comment != "" {
		return f.Field == nil
	}
	return f.Field != nil && DestinationField(f.Object, *f.Field) == b.Field
}

func (f sourceAttachment) decode() (ArchiveAttachment, error) {
	bad := SectionError("legacy_attachment")
	if !records.ValidID(f.Author) || f.Size == nil || *f.Size < 0 || f.Content == nil ||
		strings.ContainsAny(*f.Content, "\r\n") || *f.Size > int64(base64.StdEncoding.DecodedLen(len(*f.Content))) {
		return ArchiveAttachment{}, bad
	}
	data, err := base64.StdEncoding.Strict().DecodeString(*f.Content)
	if err != nil || int64(len(data)) != *f.Size {
		return ArchiveAttachment{}, bad
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != f.Checksum {
		return ArchiveAttachment{}, bad
	}
	return ArchiveAttachment{Author: f.Author, Name: f.Name, Content: data}, nil
}

func (p *RestorePlan) archiveAttachments(c *metadata.Catalog, rows []ArchiveRow) error {
	p.Attachments = nil
	bad := SectionError("legacy_attachment")
	var source map[string]json.RawMessage
	if raw := p.Sections["collaboration"]; raw != nil && json.Unmarshal(raw, &source) != nil {
		return SectionError("legacy_collaboration")
	}
	files := map[string]sourceAttachment{}
	for key, data := range source {
		if !strings.HasPrefix(key, "mp_attachment/") {
			continue
		}
		var f sourceAttachment
		if json.Unmarshal(data, &f) != nil || !records.ValidID(f.ID) || key != "mp_attachment/[\""+f.ID+"\"]" {
			return bad
		}
		files[f.ID] = f
	}
	consume := func(b *AttachmentBinding, ids []any) error {
		for i, raw := range ids {
			id, ok := raw.(string)
			f, exists := files[id]
			if !ok || !exists || !f.belongsTo(b) {
				return bad
			}
			file, err := f.decode()
			if err != nil {
				return err
			}
			// Verify all four historic thumbnails. Only the original goes
			// to storage. Native variants are rendered from its validated crop.
			if b.Image == nil || i == 0 {
				b.Files = append(b.Files, file)
			}
			// A native receipt cannot be claimed twice, even on one record.
			delete(files, id)
		}
		if len(b.Files) != 0 {
			p.Attachments = append(p.Attachments, *b)
		}
		return nil
	}
	consumeImage := func(ref records.Ref, field string, columns map[string]any, raw any) error {
		ids, err := imageSources(raw)
		if err != nil {
			return err
		}
		img := &ArchiveImage{Columns: columns}
		group := AttachmentBinding{Ref: ref, Field: field, Image: img}
		if err = consume(&group, ids); err != nil {
			return err
		}
		img.Crop, err = imageCrop(raw, group.Files[0].Content)
		if columns != nil {
			columns[field] = nil
		}
		return err
	}
	if p.AdministratorAvatar != nil {
		if err := consumeImage(records.Ref{Object: "User", ID: p.administratorID}, "recordImage", nil, p.AdministratorAvatar); err != nil {
			return err
		}
	}
	for _, row := range rows {
		for _, key := range slices.Sorted(maps.Keys(row.Data.Columns)) {
			field, _, ok := c.RecordField(row.Ref.Object, key)
			if !ok || row.Data.Columns[key] == nil {
				continue
			}
			if field.Type == "image" {
				if err := consumeImage(row.Ref, key, row.Data.Columns, row.Data.Columns[key]); err != nil {
					return err
				}
				continue
			}
			if field.Type != "attachments" {
				continue
			}
			ids, ok := row.Data.Columns[key].([]any)
			if !ok {
				return bad
			}
			if err := consume(&AttachmentBinding{Ref: row.Ref, Field: key, Column: ids}, ids); err != nil {
				return err
			}
		}
	}
	for _, key := range slices.Sorted(maps.Keys(source)) {
		if !strings.HasPrefix(key, "mp_record_comment/") {
			continue
		}
		var comment struct {
			ID          string `json:"id"`
			Object      string `json:"object_id"`
			Record      string `json:"record_id"`
			Attachments []any  `json:"attachments"`
		}
		if json.Unmarshal(source[key], &comment) != nil || !records.ValidID(comment.ID) {
			return SectionError("legacy_collaboration")
		}
		ref := records.Ref{Object: DestinationObject(comment.Object), ID: comment.Record}
		if err := consume(&AttachmentBinding{Ref: ref, Comment: comment.ID}, comment.Attachments); err != nil {
			return err
		}
	}
	if len(files) > 0 {
		// Old drafts, standalone uploads and retired field values have no
		// active claim. Do not silently expose them via another record.
		p.Warn("legacy_attachment")
	}
	return nil
}
