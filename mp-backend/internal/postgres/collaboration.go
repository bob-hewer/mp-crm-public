package postgres

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func collaborationActor(p iam.Principal) error {
	if _, ok := humanPrincipal(p); !ok {
		return iam.ErrInvalidCredential
	}
	return nil
}

func (t *recordTx) discussionAccess(ref records.Ref) error {
	if !records.ValidID(ref.ID) || !metadata.ValidObjectKey(ref.Object) {
		return records.ErrInvalid
	}
	if err := t.readableTarget(ref); err != nil {
		return err
	}
	return t.checkAccess(ref, "read_feed", nil)
}

func hiddenCollaborationTarget(err error) bool {
	return errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrForbidden) || errors.Is(err, pgx.ErrNoRows)
}

// Keyset pagination stays stable when another device removes a favorite or
// dismisses the last entry of a page. No skipped or hidden row supplies a cursor.
func collaborationCursor(at time.Time, id string) string {
	return at.UTC().Format(time.RFC3339Nano) + "_" + id
}

func collaborationBefore(before string, limit int, column string, args *[]any) (string, error) {
	if limit < 1 || limit > records.MaxCollaborationPage {
		return "", records.ErrInvalid
	}
	if before == "" {
		return "", nil
	}
	date, id, ok := strings.Cut(before, "_")
	at, err := time.Parse(time.RFC3339Nano, date)
	if !ok || err != nil || !records.ValidID(id) || before != collaborationCursor(at, id) {
		return "", records.ErrInvalid
	}
	return " AND (x.created_at,x." + column + ")<(" + addArg(args, at) + "," + addArg(args, id) + ")", nil
}

const commentProjection = `x.id::text,x.author_id::text,x.created_at,x.version,x.status<>'posted',x.body,x.body_format,coalesce(x.reply_to::text,''),x.mentions::text[],
 ARRAY(SELECT u.file_id::text FROM ` + commentUploads + ` u WHERE u.comment_id=x.id ORDER BY u.ordinal)`

func scanComment(row pgx.Row) (records.Comment, error) {
	var c records.Comment
	err := row.Scan(&c.ID, &c.AuthorID, &c.CreatedAt, &c.Version, &c.Deleted, &c.Text, &c.Format, &c.ReplyTo, &c.Mentions, &c.Attachments)
	return c, err
}

type discussionUser struct {
	canMention bool
}

// Resolve references under the viewer's User grants. API users can author
// comments, but only active humans can be mentioned.
func (t *recordTx) discussionUsers(ids []string) (map[string]discussionUser, error) {
	visible := map[string]discussionUser{}
	if len(ids) == 0 {
		return visible, nil
	}
	if err := t.allow("User", "read"); err != nil {
		if hiddenCollaborationTarget(err) {
			return visible, nil
		}
		return nil, err
	}
	args := []any{ids, iam.SystemUserID}
	scope := t.scopeFilter("User", t.decisions["User"], "read", &args)
	kind := "o." + attr("userType")
	rows, err := t.Query(t.ctx, `SELECT o.id::text,`+kind+` FROM `+accountUsers+` o JOIN `+accountIdentities+` i ON i.id=o.id AND i.object_key='User'
 LEFT JOIN `+accountCredentials+` c ON c.user_id=o.id AND c.blocked_at IS NULL
 WHERE o.id=ANY($1::text[]::uuid[]) AND o.id<>$2 AND (`+kind+`='api' OR (`+kind+`='user' AND c.user_id IS NOT NULL)) AND `+scope, args...)
	if err != nil {
		return nil, err
	}
	var id, userType string
	_, err = pgx.ForEachRow(rows, []any{&id, &userType}, func() error {
		visible[id] = discussionUser{canMention: userType == "user"}
		return nil
	})
	return visible, err
}

func (t *recordTx) managesComment(c records.Comment) bool {
	return c.AuthorID == t.actor.SubjectID || t.actor.KeyID == "" && t.membership.Administrator
}

func (t *recordTx) commentFileAccess(ref records.Ref) error {
	if t.actor.KeyID != "" || !t.cat.AllowsResource("files", "files", "create", *t.membership) ||
		!t.cat.AllowsResource("files", "files", "read", *t.membership) {
		return records.ErrForbidden
	}
	return t.checkAccess(ref, "attach", nil)
}

func (t *recordTx) projectComments(page *records.CommentPage) error {
	items := page.Items
	ids := map[string]bool{}
	for _, c := range items {
		ids[c.AuthorID] = true
		for _, id := range c.Mentions {
			ids[id] = true
		}
	}
	visible, err := t.discussionUsers(sortedKeys(ids))
	if err != nil {
		return err
	}
	// Comment uploads and downloads are browser-only, even for file-scoped keys.
	files := t.actor.KeyID == "" && t.cat.AllowsResource("files", "files", "read", *t.membership)
	for i := range items {
		c := &items[i]
		c.CanEdit = page.CanComment && !c.Deleted && t.managesComment(*c)
		c.CanDelete = c.CanEdit && (len(c.Attachments) == 0 || page.CanAttach)
		if _, ok := visible[c.AuthorID]; !ok {
			c.AuthorID = ""
		}
		c.Mentions = slices.DeleteFunc(c.Mentions, func(id string) bool { return !visible[id].canMention })
		if !files {
			c.Attachments = nil
		}
	}
	return nil
}

func (r *RecordRepository) Comments(ctx context.Context, p iam.Principal, ref records.Ref, before string, limit int) (records.CommentPage, error) {
	var page records.CommentPage
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.discussionAccess(ref); err != nil {
			return err
		}
		args := []any{ref.ID}
		boundary, err := collaborationBefore(before, limit, "id", &args)
		if err != nil {
			return err
		}
		rows, err := t.Query(ctx, "SELECT "+commentProjection+" FROM "+recordComments+" x WHERE x.record_id=$1 AND x.status<>'hidden'"+boundary+" ORDER BY x.created_at DESC,x.id DESC LIMIT "+addArg(&args, limit+1), args...)
		if err != nil {
			return err
		}
		page.Items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (records.Comment, error) { return scanComment(row) })
		if err != nil {
			return err
		}
		if len(page.Items) > limit {
			page.Items = page.Items[:limit]
			last := page.Items[limit-1]
			page.NextCursor = collaborationCursor(last.CreatedAt, last.ID)
		}
		err = t.checkAccess(ref, "comment", nil)
		if err != nil && !hiddenCollaborationTarget(err) {
			return err
		}
		page.CanComment = err == nil
		if page.CanComment {
			err = t.commentFileAccess(ref)
			if err != nil && !hiddenCollaborationTarget(err) {
				return err
			}
			page.CanAttach = err == nil
		}
		return t.projectComments(&page)
	})
	if err != nil {
		return records.CommentPage{}, err
	}
	return page, nil
}

func (r *RecordRepository) PostComment(ctx context.Context, p iam.Principal, ref records.Ref, in records.CommentInput) (records.Comment, error) {
	var result records.Comment
	if err := in.Validate(); err != nil {
		return result, err
	}
	err := r.runMutation(ctx, p, ref.Object, func(t *recordTx) error {
		if err := t.discussionAccess(ref); err != nil {
			return err
		}
		if err := t.checkAccess(ref, "comment", nil); err != nil {
			return err
		}
		if len(in.Attachments) > 0 {
			if err := t.commentFileAccess(ref); err != nil {
				return err
			}
		}
		users, err := t.discussionUsers(in.Mentions)
		if err != nil {
			return err
		}
		for _, id := range in.Mentions {
			if !users[id].canMention {
				return records.ErrNotFound
			}
		}
		var parentAuthor string
		var parentDeleted bool
		if in.ReplyTo != "" {
			if err := t.QueryRow(ctx, "SELECT author_id::text,status<>'posted' FROM "+recordComments+" WHERE record_id=$1 AND id=$2", ref.ID, in.ReplyTo).Scan(&parentAuthor, &parentDeleted); err != nil {
				return err
			}
		}
		var format any
		if len(in.Format) > 0 {
			format = in.Format
		}
		tag, err := t.Exec(ctx, `INSERT INTO `+recordComments+`(id,record_id,author_id,body,reply_to,mentions,body_format)
 VALUES($1,$2,$3,$4,nullif($5,'')::uuid,coalesce($6::text[]::uuid[],'{}'),$7) ON CONFLICT(id) DO NOTHING`,
			in.ID, ref.ID, p.SubjectID, in.Text, in.ReplyTo, in.Mentions, format)
		if err != nil {
			return err
		}
		fresh := tag.RowsAffected() == 1
		// An existing reply can still be retried after its parent is removed.
		if fresh && parentDeleted {
			return records.ErrNotFound
		}
		if fresh && len(in.Attachments) > 0 {
			if err := t.bindCommentUploads(ref, in); err != nil {
				return err
			}
		}
		stored, err := scanComment(t.QueryRow(ctx, "SELECT "+commentProjection+" FROM "+recordComments+" x WHERE x.record_id=$1 AND x.id=$2 AND x.author_id=$3", ref.ID, in.ID, p.SubjectID))
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrConflict
		}
		if err != nil {
			return err
		}
		if stored.Deleted || stored.Text != in.Text || !slices.Equal(stored.Format, in.Format) || stored.ReplyTo != in.ReplyTo ||
			!slices.Equal(stored.Mentions, in.Mentions) || !slices.Equal(stored.Attachments, in.Attachments) {
			return records.ErrConflict
		}
		if fresh {
			if err := t.notifyDiscussion(ref, in, parentAuthor); err != nil {
				return err
			}
			if err := t.commentChanged(ref, in.ID); err != nil {
				return err
			}
		}
		stored.CanEdit, stored.CanDelete = true, true
		result = stored
		return nil
	})
	if err != nil {
		return records.Comment{}, err
	}
	return result, nil
}

func (r *RecordRepository) EditComment(ctx context.Context, p iam.Principal, ref records.Ref, id string, edit records.CommentEdit) error {
	if err := edit.Validate(id); err != nil {
		return err
	}
	return r.changeComment(ctx, p, ref, id, edit.Version, func(t *recordTx, c records.Comment) error {
		var format any
		if len(edit.Format) > 0 {
			format = edit.Format
		}
		_, err := t.Exec(ctx, "UPDATE "+recordComments+" SET version=version+1,body=$2,body_format=$3 WHERE id=$1", id, edit.Text, format)
		return err
	})
}

func (r *RecordRepository) DeleteComment(ctx context.Context, p iam.Principal, ref records.Ref, id string, version int64) error {
	return r.changeComment(ctx, p, ref, id, version, func(t *recordTx, c records.Comment) error {
		if len(c.Attachments) > 0 {
			if err := t.commentFileAccess(ref); err != nil {
				return err
			}
			// Detach only this comment's files. The normal expiry trigger and
			// cleanup worker own the corresponding blobs.
			if _, err := t.Exec(ctx, `WITH files AS (DELETE FROM `+commentUploads+` WHERE comment_id=$1 RETURNING file_id)
 UPDATE `+recordUploads+` SET bound_to=NULL WHERE id IN (SELECT file_id FROM files)`, id); err != nil {
				return err
			}
		}
		if _, err := t.Exec(ctx, `WITH removed AS (DELETE FROM `+recordInbox+` WHERE comment_id=$1 RETURNING recipient_id)
 INSERT INTO `+personalChanges+` AS x(recipient_id,revision) SELECT recipient_id,1 FROM removed ORDER BY recipient_id
 ON CONFLICT(recipient_id) DO UPDATE SET revision=x.revision+1`, id); err != nil {
			return err
		}
		if _, err := t.Exec(ctx, `UPDATE `+recordComments+` SET status='deleted',body='',body_format=NULL,mentions='{}',version=version+1 WHERE id=$1`, id); err != nil {
			return err
		}
		// A deleted node stays in place while it connects live replies.
		// Keep the empty rows to reserve their IDs against delayed retries.
		_, err := t.Exec(ctx, `WITH RECURSIVE leaves AS (
 SELECT id,reply_to FROM `+recordComments+` WHERE id=$1
 AND NOT EXISTS (SELECT FROM `+recordComments+` WHERE reply_to=$1 AND status<>'hidden')
 UNION ALL
 SELECT parent.id,parent.reply_to FROM `+recordComments+` parent JOIN leaves child ON parent.id=child.reply_to
 WHERE parent.status='deleted' AND NOT EXISTS (
 SELECT FROM `+recordComments+` sibling WHERE sibling.reply_to=parent.id AND sibling.id<>child.id AND sibling.status<>'hidden'))
 UPDATE `+recordComments+` SET status='hidden' WHERE id IN (SELECT id FROM leaves)`, id)
		return err
	})
}

func (r *RecordRepository) changeComment(ctx context.Context, p iam.Principal, ref records.Ref, id string, version int64, change func(*recordTx, records.Comment) error) error {
	if !records.ValidID(id) || version < 1 || version > records.MaxSafeInteger {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, ref.Object, func(t *recordTx) error {
		if err := t.discussionAccess(ref); err != nil {
			return err
		}
		if err := t.checkAccess(ref, "comment", nil); err != nil {
			return err
		}
		c, err := scanComment(t.QueryRow(ctx, "SELECT "+commentProjection+" FROM "+recordComments+" x WHERE x.record_id=$1 AND x.id=$2 AND x.status='posted' FOR UPDATE", ref.ID, id))
		if err != nil {
			return err
		}
		if !t.managesComment(c) {
			return records.ErrForbidden
		}
		if version != c.Version {
			return records.ErrConflict
		}
		if err = change(t, c); err != nil {
			return err
		}
		return t.commentChanged(ref, id)
	})
}

// Only the upload service can stage a comment file. A generic blob UUID or a
// file in another field, discussion or account is not a transferable claim.
func (t *recordTx) bindCommentUploads(ref records.Ref, in records.CommentInput) error {
	if err := t.bindCommentFiles(ref, in.Attachments); err != nil {
		return err
	}
	tag, err := t.Exec(t.ctx, `UPDATE `+commentUploads+` u SET comment_id=$1,ordinal=upload.n
 FROM unnest($2::text[]) WITH ORDINALITY AS upload(file_id,n)
 WHERE u.file_id=upload.file_id::uuid AND u.record_id=$3 AND u.owner_id=$4 AND u.comment_id IS NULL`,
		in.ID, in.Attachments, ref.ID, t.actor.SubjectID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != int64(len(in.Attachments)) {
		return records.ErrNotFound
	}
	return nil
}

// Updating the per-record row serializes the last comment token even when
// timestamps or UUID order disagree with commit order. NOTIFY is just a hint.
func (t *recordTx) commentChanged(ref records.Ref, id string) error {
	_, err := t.Exec(t.ctx, "INSERT INTO "+commentChanges+"(record_id,comment_id) VALUES($1,$2) ON CONFLICT(record_id) DO UPDATE SET comment_id=excluded.comment_id", ref.ID, id)
	if err != nil {
		return err
	}
	return t.signalCollaboration()
}

func (t *recordTx) signalCollaboration() error {
	_, err := t.Exec(t.ctx, "NOTIFY mpcrm_collaboration_changes")
	return err
}

func (t *recordTx) advancePersonal(userID string) error {
	_, err := t.Exec(t.ctx, `INSERT INTO `+personalChanges+` AS current_state(recipient_id,revision) VALUES($1,1)
 ON CONFLICT(recipient_id) DO UPDATE SET revision=current_state.revision+1`, userID)
	if err != nil {
		return err
	}
	return t.signalCollaboration()
}

func (r *RecordRepository) CollaborationCursors(ctx context.Context, p iam.Principal, ref records.Ref) (string, int64, error) {
	if err := collaborationActor(p); err != nil {
		return "", 0, err
	}
	var comment string
	var personal int64
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := authorizePrincipal(ctx, t.Tx, p, ""); err != nil {
			return err
		}
		if ref.ID != "" {
			if !metadata.ValidObjectKey(ref.Object) || !records.ValidID(ref.ID) {
				return records.ErrInvalid
			}
			if err := t.readableTarget(ref); err != nil {
				return err
			}
			if err := t.checkAccess(ref, "read_feed", nil); err == nil {
				if err := t.QueryRow(ctx, `SELECT coalesce((SELECT c.id::text || CASE WHEN c.version=1 THEN '' ELSE ':'||c.version END
 FROM `+commentChanges+` x JOIN `+recordComments+` c ON c.id=x.comment_id WHERE x.record_id=$1),'')`, ref.ID).Scan(&comment); err != nil {
					return err
				}
			} else if !hiddenCollaborationTarget(err) {
				return err
			}
		}
		return t.QueryRow(ctx, "SELECT coalesce((SELECT revision FROM "+personalChanges+" WHERE recipient_id=$1),0)", p.SubjectID).Scan(&personal)
	})
	if err != nil {
		return "", 0, err
	}
	return comment, personal, nil
}
