package postgres

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (r *RecordRepository) SetFavorite(ctx context.Context, p iam.Principal, ref records.Ref, enabled bool) error {
	if err := collaborationActor(p); err != nil {
		return err
	}
	if !records.ValidID(ref.ID) || !metadata.ValidObjectKey(ref.Object) {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, ref.Object, func(t *recordTx) error {
		if err := t.readableTarget(ref); err != nil {
			return err
		}
		stmt := "DELETE FROM " + recordFavorites + " WHERE recipient_id=$1 AND record_id=$2"
		if enabled {
			stmt = "INSERT INTO " + recordFavorites + "(recipient_id,record_id) VALUES($1,$2) ON CONFLICT DO NOTHING"
		}
		tag, err := t.Exec(ctx, stmt, p.SubjectID, ref.ID)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		return t.advancePersonal(p.SubjectID)
	})
}

// First restrict the candidate objects to the current account. Use the record
// query's published scope predicates before counting, paging or marking any
// entries, including records that changed ownership after delivery.
func (t *recordTx) personalSelection(table string, category records.NotificationCategory) (string, []any, error) {
	if category != "" && !category.Valid() {
		return "", nil, records.ErrInvalid
	}
	if err := authorizePrincipal(t.ctx, t.Tx, t.actor, ""); err != nil {
		return "", nil, err
	}
	args := []any{t.actor.SubjectID}
	from := " FROM " + table + " x LEFT JOIN " + accountIdentities + " i ON i.id=x.record_id LEFT JOIN " + lifecycle + " l ON l.id=i.id"
	if table == recordInbox {
		from += " LEFT JOIN " + outgoingRules + " w ON w.id=x.webhook_id"
	}
	from += " WHERE x.recipient_id=$1 AND l.deleted_at IS NULL AND (i.object_key='User' OR l.version IS NOT NULL OR x.record_id IS NULL)"
	if table == recordInbox {
		from += " AND x.dismissed_at IS NULL"
		if category != "" {
			from += " AND x.category=" + addArg(&args, category)
		}
	}
	rows, err := t.Query(t.ctx, "SELECT DISTINCT i.object_key"+from+" AND i.object_key IS NOT NULL", args...)
	if err != nil {
		return "", nil, err
	}
	objects, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", nil, err
	}
	filters := []string{"FALSE"}
	if table == recordInbox {
		// authorizePrincipal has already verified the active human account.
		filters = append(filters, "(w.id IS NOT NULL AND EXISTS(SELECT FROM "+administrators+" WHERE user_id=$1))")
	}
	for _, object := range objects {
		err := t.allow(object, "read")
		if err == nil && table == recordInbox {
			err = t.allow(object, "read_feed")
		}
		if hiddenCollaborationTarget(err) {
			continue
		}
		if err != nil {
			return "", nil, err
		}
		d := t.decisions[object]
		source := selection{}
		scope := t.sourceFilter(object, d, "read", &args, &source)
		if table == recordInbox {
			scope += " AND " + t.sourceFilter(object, d, "read_feed", &args, &source)
		}
		filters = append(filters, "(i.object_key="+addArg(&args, object)+" AND EXISTS (SELECT FROM "+objectTable(object)+" o"+source.tables+" WHERE o.id=x.record_id AND "+scope+"))")
	}
	return from + " AND (" + strings.Join(filters, " OR ") + ")", args, nil
}

func (r *RecordRepository) Favorites(ctx context.Context, p iam.Principal, before string, limit int) (records.CollaborationPage[records.Favorite], error) {
	var page records.CollaborationPage[records.Favorite]
	if err := collaborationActor(p); err != nil {
		return page, err
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		from, args, err := t.personalSelection(recordFavorites, "")
		if err != nil {
			return err
		}
		boundary, err := collaborationBefore(before, limit, "record_id", &args)
		if err != nil {
			return err
		}
		rows, err := t.Query(ctx, "SELECT i.object_key,x.record_id::text,x.created_at"+from+boundary+" ORDER BY x.created_at DESC,x.record_id DESC LIMIT "+addArg(&args, limit+1), args...)
		if err != nil {
			return err
		}
		page.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[records.Favorite])
		if err != nil {
			return err
		}
		if len(page.Items) > limit {
			page.Items = page.Items[:limit]
			last := page.Items[limit-1]
			page.NextCursor = collaborationCursor(last.CreatedAt, last.RecordID)
		}
		return nil
	})
	if err != nil {
		return records.CollaborationPage[records.Favorite]{}, err
	}
	return page, nil
}

func (r *RecordRepository) Notifications(ctx context.Context, p iam.Principal, category records.NotificationCategory, before string, limit int) (records.Inbox, error) {
	var page records.Inbox
	if err := collaborationActor(p); err != nil {
		return page, err
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		from, args, err := t.personalSelection(recordInbox, category)
		if err != nil {
			return err
		}
		if err := t.QueryRow(ctx, "SELECT count(*)"+from+" AND x.read_at IS NULL", args...).Scan(&page.Unread); err != nil {
			return err
		}
		boundary, err := collaborationBefore(before, limit, "id", &args)
		if err != nil {
			return err
		}
		rows, err := t.Query(ctx, "SELECT x.id::text,coalesce(i.object_key,''),coalesce(x.record_id::text,''),coalesce(w.id::text,''),coalesce(w.label,''),coalesce(x.comment_id::text,''),x.category,x.created_at,x.read_at"+from+boundary+" ORDER BY x.created_at DESC,x.id DESC LIMIT "+addArg(&args, limit+1), args...)
		if err != nil {
			return err
		}
		page.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[records.Notification])
		if err != nil {
			return err
		}
		if len(page.Items) > limit {
			page.Items = page.Items[:limit]
			last := page.Items[limit-1]
			page.NextCursor = collaborationCursor(last.CreatedAt, last.ID)
		}
		return nil
	})
	if err != nil {
		return records.Inbox{}, err
	}
	return page, nil
}

func (r *RecordRepository) ReadAllNotifications(ctx context.Context, p iam.Principal, category records.NotificationCategory) error {
	if err := collaborationActor(p); err != nil {
		return err
	}
	return r.runMutation(ctx, p, "", func(t *recordTx) error {
		from, args, err := t.personalSelection(recordInbox, category)
		if err != nil {
			return err
		}
		tag, err := t.Exec(ctx, "UPDATE "+recordInbox+" SET read_at=statement_timestamp() WHERE id IN (SELECT x.id"+from+" AND x.read_at IS NULL)", args...)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		return t.advancePersonal(p.SubjectID)
	})
}

// Neither a guessed ID nor a previous delivery proves current permission.
// Denied, dismissed and other accounts' entries look the same as absent ones.
func (t *recordTx) visibleNotification(id string) (bool, records.NotificationCategory, error) {
	if !records.ValidID(id) {
		return false, "", records.ErrInvalid
	}
	if err := authorizePrincipal(t.ctx, t.Tx, t.actor, ""); err != nil {
		return false, "", err
	}
	var ref records.Ref
	var unread bool
	var category records.NotificationCategory
	err := t.QueryRow(t.ctx, `SELECT coalesce(i.object_key,''),coalesce(x.record_id::text,''),x.read_at IS NULL,x.category FROM `+recordInbox+` x
 LEFT JOIN `+accountIdentities+` i ON i.id=x.record_id WHERE x.id=$1 AND x.recipient_id=$2 AND x.dismissed_at IS NULL`, id, t.actor.SubjectID).Scan(&ref.Object, &ref.ID, &unread, &category)
	if err != nil {
		return false, "", err
	}
	if category == records.WebhookDisabled {
		return unread, category, lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrNotFound)
	}
	if err := t.discussionAccess(ref); err != nil {
		if hiddenCollaborationTarget(err) {
			return false, "", records.ErrNotFound
		}
		return false, "", err
	}
	return unread, category, nil
}

func (r *RecordRepository) AcknowledgeNotification(ctx context.Context, p iam.Principal, id string, dismiss bool) error {
	if err := collaborationActor(p); err != nil {
		return err
	}
	return r.runMutation(ctx, p, "", func(t *recordTx) error {
		unread, _, err := t.visibleNotification(id)
		if err != nil || (!unread && !dismiss) {
			return err
		}
		column := "read_at"
		if dismiss {
			column = "dismissed_at"
		}
		if _, err := t.Exec(ctx, "UPDATE "+recordInbox+" SET "+column+"=statement_timestamp() WHERE id=$1 AND recipient_id=$2", id, p.SubjectID); err != nil {
			return err
		}
		return t.advancePersonal(p.SubjectID)
	})
}

func (r *RecordRepository) CanPushNotification(ctx context.Context, recipientID, notificationID string) (bool, error) {
	var unread bool
	err := r.run(ctx, iam.Principal{SubjectID: recipientID}, func(t *recordTx) error {
		visible, category, err := t.visibleNotification(notificationID)
		if err != nil || !visible || category == records.WebhookDisabled {
			return err
		}
		unread, err = pushCategoryEnabled(ctx, t.Tx, recipientID, category)
		return err
	})
	if hiddenCollaborationTarget(err) || errors.Is(err, iam.ErrInvalidCredential) {
		return false, nil
	}
	return err == nil && unread, err
}

// Share the publication and SERIALIZABLE snapshot, never the sender's actor,
// membership or permission caches. A failed delivery decision rolls back the
// originating write. A recipient who cannot read the discussion is skipped.
func (t *recordTx) deliverNotification(ref records.Ref, recipient, commentID string, category records.NotificationCategory) error {
	if recipient == t.actor.SubjectID && category != records.TaskReminder && category != records.TaskDigest {
		return nil
	}
	viewer := recordTx{Tx: t.Tx, ctx: t.ctx, recordModel: t.recordModel, actor: iam.Principal{SubjectID: recipient}, permissions: map[[2]string]bool{}, decisions: map[string]metadata.RecordAccess{}}
	if err := viewer.discussionAccess(ref); err != nil {
		if hiddenCollaborationTarget(err) || errors.Is(err, iam.ErrInvalidCredential) {
			return nil
		}
		return err
	}
	if category == records.TaskDigest {
		// An inaccessible task must not consume the recipient's daily signal.
		tag, err := t.Exec(t.ctx, `INSERT INTO `+taskDigests+` AS d(recipient,day) VALUES($1,$2)
 ON CONFLICT(recipient) DO UPDATE SET day=excluded.day WHERE d.day<excluded.day`, recipient, t.evaluationTime.UTC().Format(time.DateOnly))
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
	}
	var id string
	if err := t.QueryRow(t.ctx, `INSERT INTO `+recordInbox+`(recipient_id,record_id,comment_id,category)
 VALUES($1,$2,nullif($3,'')::uuid,$4) RETURNING id::text`, recipient, ref.ID, commentID, category).Scan(&id); err != nil {
		return err
	}
	if err := enqueueInboxPush(t.ctx, t.Tx, recipient, id, category); err != nil {
		return err
	}
	return t.advancePersonal(recipient)
}

func (t *recordTx) notifyDiscussion(ref records.Ref, in records.CommentInput, parentAuthor string) error {
	rows, err := t.Query(t.ctx, "SELECT recipient_id::text FROM "+recordFavorites+" WHERE record_id=$1", ref.ID)
	if err != nil {
		return err
	}
	followers, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	// A mention outranks a reply, which outranks a passive subscription.
	recipients := map[string]records.NotificationCategory{}
	for _, id := range followers {
		recipients[id] = records.FavoriteChange
	}
	if parentAuthor != "" {
		recipients[parentAuthor] = records.Reply
	}
	for _, id := range in.Mentions {
		recipients[id] = records.Mention
	}
	for _, id := range sortedKeys(recipients) {
		if err := t.deliverNotification(ref, id, in.ID, recipients[id]); err != nil {
			return err
		}
	}
	return nil
}

type favoriteSubscription struct{ Recipient, Record string }

// One indexed lookup for the complete history batch. Do not copy field names
// or values into durable inbox rows, live messages or push payloads.
func readFavorites(reads *pgx.Batch, ids []string, sender string, subscriptions *[]favoriteSubscription) {
	if len(ids) == 0 {
		return
	}
	reads.Queue(`SELECT recipient_id::text,record_id::text FROM `+recordFavorites+`
 WHERE record_id=ANY($1::text[]::uuid[]) AND recipient_id<>$2 ORDER BY recipient_id,record_id`, ids, sender).Query(func(rows pgx.Rows) error {
		var err error
		*subscriptions, err = pgx.CollectRows(rows, pgx.RowToStructByPos[favoriteSubscription])
		return err
	})
}

func (t *recordTx) notifyFavorites(subscriptions []favoriteSubscription) error {
	for _, s := range subscriptions {
		ref := records.Ref{Object: t.history[s.Record].Object, ID: s.Record}
		if err := t.deliverNotification(ref, s.Recipient, "", records.FavoriteChange); err != nil {
			return err
		}
	}
	return nil
}
