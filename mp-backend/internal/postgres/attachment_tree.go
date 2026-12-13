package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

var _ records.AttachmentTreeRepository = (*RecordRepository)(nil)

// AttachmentTree expands one folder. The client supplies a path, never a
// previously authorized record. Check all edges in the same snapshot as the page.
func (r *RecordRepository) AttachmentTree(ctx context.Context, p access.Principal, root records.Ref, q records.AttachmentTreeQuery) (records.AttachmentTreePage, error) {
	if _, ok := humanPrincipal(p); !ok {
		return records.AttachmentTreePage{}, access.ErrInvalidCredential
	}
	if q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	if !q.Valid() || !metadata.ValidObjectKey(root.Object) || !records.ValidID(root.ID) {
		return records.AttachmentTreePage{}, records.ErrInvalid
	}
	var items []records.AttachmentTreeItem
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.fileGrant("read"); err != nil {
			return err
		}
		var err error
		items, err = t.attachmentItems(root, q)
		return err
	})
	if err != nil {
		return records.AttachmentTreePage{}, err
	}
	page := records.AttachmentTreePage{Items: items, MaxDepth: records.MaxAttachmentDepth}
	if len(items) > q.Limit {
		page.Items = items[:q.Limit]
		next := q.Offset + q.Limit
		page.NextOffset = &next
	}
	return page, nil
}

func (t *recordTx) attachmentItems(ref records.Ref, q records.AttachmentTreeQuery) ([]records.AttachmentTreeItem, error) {
	mask, err := t.attachmentScope(ref, endpoint{})
	if err != nil {
		return nil, err
	}
	ancestors := []string{ref.ID}
	for _, hop := range q.Path {
		folder, err := t.attachmentFolder(ref.Object, mask, hop.Field, true)
		if err != nil {
			return nil, err
		}
		if !slices.Contains(folder.targets, hop.Object) || slices.Contains(ancestors, hop.ID) {
			return nil, records.ErrNotFound
		}
		from := endpoint{ref, hop.Field}
		ref = records.Ref{Object: hop.Object, ID: hop.ID}
		mask, err = t.attachmentScope(ref, from)
		if err != nil {
			return nil, err
		}
		ancestors = append(ancestors, ref.ID)
	}
	descend := len(q.Path) < records.MaxAttachmentDepth
	if q.Field != "" {
		folder, err := t.attachmentFolder(ref.Object, mask, q.Field, descend)
		if err != nil {
			return nil, err
		}
		switch folder.item.Kind {
		case "image", "attachments":
			return t.attachmentFiles(ref, folder.item.Kind, q)
		case "relation":
			return t.attachmentMembers(ref, folder, ancestors, q)
		default:
			return nil, records.ErrNotFound
		}
	}

	// Empty folders are metadata too. Listing them does not walk any links.
	keys, _ := t.cat.RecordFields(ref.Object)
	var images, files, links []records.AttachmentTreeItem
	for _, key := range keys {
		folder, err := t.attachmentFolder(ref.Object, mask, key, descend)
		if err != nil {
			return nil, err
		}
		switch folder.item.Kind {
		case "image":
			images = append(images, folder.item)
		case "attachments":
			files = append(files, folder.item)
		case "relation":
			links = append(links, folder.item)
		}
	}
	all := make([]records.AttachmentTreeItem, 0, len(images)+len(files)+len(links))
	all = append(all, images...)
	all = append(all, files...)
	all = append(all, links...)
	return all[min(q.Offset, len(all)):], nil
}

func (t *recordTx) attachmentScope(ref records.Ref, from endpoint) (metadata.RowScopes, error) {
	if err := t.allow(ref.Object, "read"); err != nil {
		return 0, err
	}
	plan := t.baseSelection(ref.Object)
	plan.from += " AND o.id=" + addArg(&plan.args, ref.ID) + "::uuid"
	if from.field != "" {
		b, _ := t.cat.RelationBinding(from.anchor.Object, from.field)
		table, anchor, member := relationStorage(b)
		plan.from += " AND EXISTS (SELECT FROM " + table + " e WHERE e." + anchor + "=" + addArg(&plan.args, from.anchor.ID) + "::uuid AND e." + member + "=o.id)"
	}
	var mask metadata.RowScopes
	err := t.QueryRow(t.ctx, "SELECT "+plan.mask+plan.tables+plan.from, plan.args...).Scan(&mask)
	return mask, err
}

type attachmentFolder struct {
	item    records.AttachmentTreeItem
	targets []string
	names   bool
}

func (t *recordTx) attachmentFolder(object string, mask metadata.RowScopes, key string, descend bool) (attachmentFolder, error) {
	var folder attachmentFolder
	f := t.defs.Objects[object].Fields[key]
	ft := t.defs.FieldTypes[f.Type]
	d := t.decisions[object]
	switch {
	case ft.Component == "image" || ft.Component == "attachments":
		if !records.ReadableField(t.cat, t.actor, object, key) || !t.cat.AttributeUse(object, key).Visible || !d.PermitsValue("read", mask, key, key) {
			return folder, nil
		}
		folder.item.Kind = ft.Component
	case descend && ft.Relation != "" && f.Type != "createdBy" && f.Type != "updatedBy" && string(f.Settings["systemManaged"]) != "true":
		if !t.relationIdentityVisible(object, key, mask) {
			return folder, nil
		}
		for _, target := range t.cat.RelationTargets(object, key) {
			err := t.allow(target, "read")
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			if err != nil {
				return folder, err
			}
			folder.targets = append(folder.targets, target)
		}
		if len(folder.targets) == 0 {
			return folder, nil
		}
		for _, a := range ft.Attributes {
			if a.Role == "name" {
				name := key + a.Suffix
				folder.names = t.cat.AttributeUse(object, name).Visible && d.PermitsValue("read", mask, key, name)
			}
		}
		folder.item.Kind = "relation"
	default:
		return folder, nil
	}
	folder.item.Field = key
	if raw := f.Settings["label"]; raw != nil && t.cat.FieldSetting(object, key, "/settings/label").Visible {
		_ = json.Unmarshal(raw, &folder.item.Label)
	}
	return folder, nil
}

// Join the saved value against bound originals. A staged upload, a stale
// receipt or a rendition cannot enter the page through its binding alone.
func (t *recordTx) attachmentFiles(ref records.Ref, kind string, q records.AttachmentTreeQuery) ([]records.AttachmentTreeItem, error) {
	ids := "to_jsonb(o." + attr(q.Field) + ")"
	if kind == "image" {
		ids = "jsonb_build_array(" + ids + "->>'id')"
	}
	stmt := `SELECT u.id::text,u.file_name,(u.meta->>'size')::bigint FROM ` + objectTable(ref.Object) + ` o
		CROSS JOIN LATERAL jsonb_array_elements_text(` + ids + `) WITH ORDINALITY AS v(id,ord)
		JOIN ` + recordUploads + ` u ON u.id=v.id::uuid AND u.bound_to=o.id
		WHERE o.id=$1 AND u.object_key=$2 AND u.field_key=$3 AND u.variant='' AND u.original IS NULL AND u.ready AND NOT u.deleting
		ORDER BY v.ord LIMIT $4 OFFSET $5`
	rows, err := t.Query(t.ctx, stmt, ref.ID, ref.Object, q.Field, q.Limit+1, q.Offset)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (records.AttachmentTreeItem, error) {
		item := records.AttachmentTreeItem{Kind: "file"}
		err := row.Scan(&item.ID, &item.Name, &item.Size)
		return item, err
	})
}

// Apply each target type's row scope before pagination. A closed link
// contributes neither its label nor a gap in the sequence of visible rows.
func (t *recordTx) attachmentMembers(ref records.Ref, folder attachmentFolder, ancestors []string, q records.AttachmentTreeQuery) ([]records.AttachmentTreeItem, error) {
	b, _ := t.cat.RelationBinding(ref.Object, q.Field)
	table, anchor, member := relationStorage(b)
	args := []any{ref.ID, ancestors}
	var branches []string
	for _, obj := range folder.targets {
		label := "''::text"
		if title := t.relationTitle(obj); folder.names && title != "" {
			label = "COALESCE(o." + attr(title) + "::text,'')"
		}
		target := addArg(&args, obj)
		active := activeKeyPredicate(obj, "o") + activeClause(obj)
		scope := t.scopeFilter(obj, t.decisions[obj], "read", &args)
		branch := `SELECT i.object_key,o.id,` + label + ` AS name FROM ` + table + ` e
			JOIN ` + objectTable(obj) + ` o ON o.id=e.` + member + `
			JOIN ` + accountIdentities + ` i ON i.id=o.id AND i.object_key=` + target + `
			LEFT JOIN ` + lifecycle + ` l ON l.id=o.id
			WHERE e.` + anchor + `=$1 AND o.id<>ALL($2::text[]::uuid[]) AND ` + active + " AND " + scope
		branches = append(branches, branch)
	}
	stmt := "SELECT object_key,id::text,name FROM (" + strings.Join(branches, " UNION ALL ") +
		") children ORDER BY object_key,children.id LIMIT " + addArg(&args, q.Limit+1) + " OFFSET " + addArg(&args, q.Offset)
	rows, err := t.Query(t.ctx, stmt, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (records.AttachmentTreeItem, error) {
		item := records.AttachmentTreeItem{Kind: "record"}
		err := row.Scan(&item.Object, &item.ID, &item.Name)
		return item, err
	})
}
