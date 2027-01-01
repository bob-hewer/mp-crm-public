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
	"mpcrm/internal/core/storage"
)

var _ records.AttachmentTreeRepository = (*RecordRepository)(nil)

func attachmentDepth(root records.Ref) int {
	// A task's Files panel belongs to that task and its discussion. A
	// dependency graph can span several projects and unrelated CRM records.
	if root.Object == "Task" {
		return 0
	}
	return records.MaxAttachmentDepth
}

// AttachmentTree expands one folder. The client supplies a path, never a
// previously authorized record. Check all edges in the same snapshot as the page.
func (r *RecordRepository) AttachmentTree(ctx context.Context, p access.Principal, root records.Ref, q records.AttachmentTreeQuery) (records.AttachmentTreePage, error) {
	if _, ok := humanPrincipal(p); !ok {
		return records.AttachmentTreePage{}, access.ErrInvalidCredential
	}
	if q.Limit == 0 {
		q.Limit = records.DefaultPageSize
	}
	if !q.Valid() || len(q.Path) > attachmentDepth(root) || !metadata.ValidObjectKey(root.Object) || !records.ValidID(root.ID) {
		return records.AttachmentTreePage{}, records.ErrInvalid
	}
	var items []records.AttachmentTreeItem
	var total *int64
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.fileGrant("read"); err != nil {
			return err
		}
		var err error
		items, err = t.attachmentItems(root, q)
		if err != nil || !q.IncludeTotal {
			return err
		}
		n, err := t.attachmentTotal(root)
		total = &n
		return err
	})
	if err != nil {
		return records.AttachmentTreePage{}, err
	}
	page := records.AttachmentTreePage{Items: items, Total: total, MaxDepth: attachmentDepth(root)}
	if len(items) > q.Limit {
		page.Items = items[:q.Limit]
		next := q.Offset + q.Limit
		page.NextOffset = &next
	}
	return page, nil
}

func (t *recordTx) attachmentItems(ref records.Ref, q records.AttachmentTreeQuery) ([]records.AttachmentTreeItem, error) {
	descend := len(q.Path) < attachmentDepth(ref)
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
	if q.Field == storage.CommentField {
		if err := t.discussionAccess(ref); err != nil {
			if hiddenCollaborationTarget(err) {
				return nil, records.ErrNotFound
			}
			return nil, err
		}
		return t.attachmentFiles(ref, discussionFolder, q)
	}
	if q.Field != "" {
		folder, err := t.attachmentFolder(ref.Object, mask, q.Field, descend)
		if err != nil {
			return nil, err
		}
		switch folder.item.Kind {
		case "image", "attachments":
			return t.attachmentFiles(ref, folder, q)
		case "relation":
			return t.attachmentMembers(ref, folder, ancestors, q)
		default:
			return nil, records.ErrNotFound
		}
	}

	err = t.discussionAccess(ref)
	if err != nil && !hiddenCollaborationTarget(err) {
		return nil, err
	}
	folders, err := t.attachmentFolders(ref.Object, mask, descend, err == nil)
	if err != nil {
		return nil, err
	}
	items := make([]records.AttachmentTreeItem, 0, min(len(folders), q.Limit+1))
	for _, folder := range folders[min(len(folders), q.Offset):] {
		items = append(items, folder.item)
		if len(items) > q.Limit {
			break
		}
	}
	return items, nil
}

// Empty folders are metadata too. Listing them does not walk any links.
func (t *recordTx) attachmentFolders(object string, mask metadata.RowScopes, descend, feed bool) ([]attachmentFolder, error) {
	keys, _ := t.cat.RecordFields(object)
	var images, files, documents, links []attachmentFolder
	for _, key := range keys {
		folder, err := t.attachmentFolder(object, mask, key, descend)
		if err != nil {
			return nil, err
		}
		switch folder.item.Kind {
		case "image":
			images = append(images, folder)
		case "attachments":
			if folder.richText {
				documents = append(documents, folder)
			} else {
				files = append(files, folder)
			}
		case "relation":
			links = append(links, folder)
		}
	}
	if feed {
		documents = append(documents, discussionFolder)
	}
	return slices.Concat(images, files, documents, links), nil
}

func (t *recordTx) attachmentScope(ref records.Ref, from endpoint) (metadata.RowScopes, error) {
	if err := t.allow(ref.Object, "read"); err != nil {
		return 0, err
	}
	plan := t.baseSelection(ref.Object)
	plan.from += " AND o.id=" + addArg(&plan.args, ref.ID) + "::uuid"
	if from.field != "" {
		b, _ := t.cat.RelationBinding(from.anchor.Object, from.field)
		t.restrictMembers(&plan, b, from.anchor.ID)
	}
	var mask metadata.RowScopes
	err := t.QueryRow(t.ctx, "SELECT "+plan.mask+plan.tables+plan.from, plan.args...).Scan(&mask)
	return mask, err
}

var discussionFolder = attachmentFolder{item: records.AttachmentTreeItem{Kind: "comments", Field: storage.CommentField}}

type attachmentFolder struct {
	item     records.AttachmentTreeItem
	targets  []string
	names    bool
	richText bool
}

func (t *recordTx) attachmentFolder(object string, mask metadata.RowScopes, key string, descend bool) (attachmentFolder, error) {
	var folder attachmentFolder
	f := t.defs.Objects[object].Fields[key]
	ft := t.defs.FieldTypes[f.Type]
	d := t.decisions[object]
	switch {
	case ft.Component == "image" || ft.Component == "attachments" || ft.Component == "rich_text":
		if !records.ReadableField(t.cat, t.actor, object, key) || !t.cat.AttributeUse(object, key).Visible || !d.PermitsValue("read", mask, key, key) {
			return folder, nil
		}
		folder.item.Kind = ft.Component
		if ft.Component == "rich_text" {
			folder.richText = true
			folder.item.Kind = "attachments"
		}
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

// Listing and counting must agree on bound originals. A staged upload, a
// stale receipt or a rendition cannot enter either through its binding alone.
func (folder attachmentFolder) originals(object string) (from, order string) {
	field, kind := folder.item.Field, folder.item.Kind
	const visible = ` AND u.object_key=$2 AND u.field_key=$3 AND u.variant='' AND u.original IS NULL AND u.ready AND NOT u.deleting`
	if kind == "comments" {
		return ` FROM ` + recordComments + ` c
            JOIN ` + commentUploads + ` a ON a.record_id=c.record_id AND a.comment_id=c.id
            JOIN ` + recordUploads + ` u ON u.id=a.file_id AND u.bound_to=c.record_id
            WHERE c.record_id=ANY($1::text[]::uuid[])` + visible, "c.created_at DESC,c.id DESC,a.ordinal"
	}
	ids := "to_jsonb(o." + attr(field) + ")"
	if kind == "image" {
		ids = "jsonb_build_array(" + ids + "->>'id')"
	}
	entries := "jsonb_array_elements_text(" + ids + ") WITH ORDINALITY"
	if folder.richText {
		// Multiple blocks can share one original. Keep the first occurrence
		// for pagination, even when that block lives in a table or column.
		entries = `(SELECT file #>> '{}' AS id, min(pos) AS ord FROM jsonb_path_query(` + ids + `,
			'$.doc.**.attrs.fileId') WITH ORDINALITY AS media(file,pos)
			WHERE jsonb_typeof(file)='string' GROUP BY file)`
	}
	return ` FROM ` + objectTable(object) + ` o
        CROSS JOIN LATERAL ` + entries + ` AS v(id,ord)
        JOIN ` + recordUploads + ` u ON u.id=v.id::uuid AND u.bound_to=o.id
        WHERE o.id=ANY($1::text[]::uuid[])` + visible, "v.ord"
}

func (t *recordTx) attachmentFiles(ref records.Ref, folder attachmentFolder, q records.AttachmentTreeQuery) ([]records.AttachmentTreeItem, error) {
	from, order := folder.originals(ref.Object)
	stmt := `SELECT u.id::text,u.file_name,(u.meta->>'size')::bigint` + from + " ORDER BY " + order + " LIMIT $4 OFFSET $5"
	rows, err := t.Query(t.ctx, stmt, []string{ref.ID}, ref.Object, q.Field, q.Limit+1, q.Offset)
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
	args := []any{ref.ID, ancestors}
	table, anchor, member := t.projectedRelationStorage(b, &args)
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
