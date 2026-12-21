package postgres

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func discussionMember(t *testing.T, repo *aclFixture, admin iam.Principal, name string) iam.Principal {
	t.Helper()
	ctx := t.Context()
	accounts := repo.service.Accounts()
	invite, err := accounts.IssueInvitation(ctx, admin, name, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := iam.NewRegistration(accounts).Register(ctx, name, "fixture for forum membership", &invite); err != nil {
		t.Fatal(err)
	}
	id, _, err := accounts.Credential(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	return iam.Principal{SubjectID: id}
}

func TestCollaborationVisibilityAndDelivery(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`)}})
	member := discussionMember(t, repo, admin, "reviewer")
	stranger := discussionMember(t, repo, admin, "stranger")
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "Reviewer", "key": "note_reviewer", "users": []any{map[string]any{"id": member.SubjectID}}})
	grants := []records.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all", Fields: []string{"owner"}},
		{RoleID: role.ID, Action: "read_feed", Scope: "all"},
		{RoleID: role.ID, Action: "comment", Scope: "all"},
	}
	publish := func(n int) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Note", records.ObjectACL{OwnerField: "owner", Grants: grants[:n]}); err != nil {
			t.Fatal(err)
		}
	}
	publish(3)
	newCard := func(owner string) records.Ref {
		row := fCreate(t, repo, admin, "Note", map[string]any{"name": "confidential title", "ownerId": owner})
		return records.Ref{Object: "Note", ID: row.ID}
	}
	card, other := newCard(member.SubjectID), newCard(admin.SubjectID)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	inbox := func(actor iam.Principal, cat records.NotificationCategory, n int, unread int64) []records.Notification {
		t.Helper()
		got, err := repo.Notifications(ctx, actor, cat, "", 50)
		if err != nil || len(got.Items) != n || got.Unread != unread {
			t.Fatal("inbox", cat, got, err)
		}
		raw, err := json.Marshal(got)
		if err != nil || strings.Contains(string(raw), "confidential") {
			t.Fatal("private content in inbox", string(raw), err)
		}
		return got.Items
	}
	check(repo.SetFavorite(ctx, member, card, true))
	check(repo.SetFavorite(ctx, member, card, true))
	check(repo.SetFavorite(ctx, member, other, true))
	page, err := repo.Favorites(ctx, member, "", 1)
	if err != nil || len(page.Items) != 1 || page.NextCursor == "" || page.Items[0].RecordID != other.ID {
		t.Fatal(page, err)
	}
	check(repo.SetFavorite(ctx, member, other, false))
	next, err := repo.Favorites(ctx, member, page.NextCursor, 1)
	if err != nil || len(next.Items) != 1 || next.Items[0].RecordID != card.ID || next.NextCursor != "" {
		t.Fatal(next, err)
	}
	check(repo.SetFavorite(ctx, member, other, true))
	if adminPage, err := repo.Favorites(ctx, admin, "", 10); err != nil || len(adminPage.Items) != 0 {
		t.Fatal(adminPage, err)
	}
	if err := repo.SetFavorite(ctx, stranger, card, true); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}

	post := func(actor iam.Principal, ref records.Ref, in records.CommentInput) records.Comment {
		t.Helper()
		c, err := repo.PostComment(ctx, actor, ref, in)
		if err != nil || c.ID != in.ID || c.CreatedAt.IsZero() || !slices.Equal(c.Format, in.Format) {
			t.Fatal(c, err)
		}
		return c
	}
	root := post(member, card, records.CommentInput{ID: records.NewID(), Text: "confidential discussion"})
	inbox(member, "", 0, 0)
	if _, err := repo.PostComment(ctx, member, card, records.CommentInput{ID: records.NewID(), Text: "mention", Mentions: []string{admin.SubjectID}}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("inaccessible mention", err)
	}
	reply := records.CommentInput{ID: records.NewID(), ReplyTo: root.ID, Text: "confidential 💬 reply", Format: []records.CommentSpan{
		{From: 0, To: 12, Bold: true, Italic: true},
		{From: 13, To: 14, Code: true},
		{From: 15, To: 20, Strike: true, Href: "https://example.test/discussion"},
	}}
	if _, err := repo.PostComment(ctx, admin, other, reply); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("cross-record reply", err)
	}
	first := post(admin, card, reply)
	if again := post(admin, card, reply); !again.CreatedAt.Equal(first.CreatedAt) {
		t.Fatal("retry changed creation time")
	}
	changed := reply
	changed.Format = slices.Clone(reply.Format)
	changed.Format[2].Href = "https://example.test/other"
	if _, err := repo.PostComment(ctx, admin, card, changed); !errors.Is(err, records.ErrConflict) {
		t.Fatal("ID reused for different formatting", err)
	}
	changed.Format = nil
	if _, err := repo.PostComment(ctx, admin, card, changed); !errors.Is(err, records.ErrConflict) {
		t.Fatal("retry removed formatting", err)
	}
	changed = reply
	changed.Text = "confidential 💬 other"
	if _, err := repo.PostComment(ctx, admin, card, changed); !errors.Is(err, records.ErrConflict) {
		t.Fatal("ID reused for different content", err)
	}
	notification := inbox(member, "", 1, 1)[0]
	if notification.Category != records.Reply || notification.CommentID != reply.ID {
		t.Fatal(notification)
	}
	if allowed, err := repo.CanPushNotification(ctx, member.SubjectID, notification.ID); err != nil || !allowed {
		t.Fatal("missing wakeup", err)
	}
	if err := repo.AcknowledgeNotification(ctx, admin, notification.ID, true); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("recipient isolation", err)
	}
	check(repo.AcknowledgeNotification(ctx, member, notification.ID, false))
	check(repo.AcknowledgeNotification(ctx, member, notification.ID, false))
	if allowed, err := repo.CanPushNotification(ctx, member.SubjectID, notification.ID); err != nil || allowed {
		t.Fatal("read item pushed", err)
	}
	mention := records.CommentInput{ID: records.NewID(), ReplyTo: root.ID, Text: "confidential mention", Mentions: []string{member.SubjectID, stranger.SubjectID, admin.SubjectID}}
	post(admin, card, mention)
	post(admin, card, mention)
	inbox(admin, "", 0, 0)
	inbox(stranger, "", 0, 0)
	inbox(member, "", 2, 1)
	if got := inbox(member, records.Mention, 1, 1)[0]; got.CommentID != mention.ID {
		t.Fatal(got)
	}
	comments, err := repo.Comments(ctx, member, card, "", 1)
	if err != nil || len(comments.Items) != 1 || comments.NextCursor == "" || comments.Items[0].ID != mention.ID || comments.Items[0].AuthorID != "" || len(comments.Items[0].Mentions) != 0 {
		t.Fatal("author or mentions escaped User ACL", comments, err)
	}
	older, err := repo.Comments(ctx, admin, card, comments.NextCursor, 2)
	if err != nil || len(older.Items) != 2 || older.Items[0].ReplyTo != root.ID || older.Items[1].AuthorID != member.SubjectID || older.NextCursor != "" {
		t.Fatal(older, err)
	}
	if older.Items[0].Text != reply.Text || !slices.Equal(older.Items[0].Format, reply.Format) || older.Items[1].Format != nil {
		t.Fatal("formatted reply or plain comment changed", older)
	}
	token, rev, err := repo.CollaborationCursors(ctx, member, card)
	if err != nil || token != mention.ID || rev < 1 {
		t.Fatal(token, rev, err)
	}
	if row, err := repo.Get(ctx, admin, card.Object, card.ID); err != nil || row.Version != 1 {
		t.Fatal("comments changed record version", row, err)
	}
	if _, err := repo.Update(ctx, admin, other.Object, other.ID, records.Change{Version: 1, Values: map[string]any{"name": "confidential update"}}); err != nil {
		t.Fatal(err)
	}
	favoriteChange := inbox(member, records.FavoriteChange, 1, 1)[0]
	if favoriteChange.RecordID != other.ID || favoriteChange.CommentID != "" {
		t.Fatal(favoriteChange)
	}
	check(repo.ReadAllNotifications(ctx, member, records.Mention))
	inbox(member, "", 3, 1)
	firstPage, err := repo.Notifications(ctx, member, "", "", 1)
	if err != nil || firstPage.NextCursor == "" || firstPage.Unread != 1 {
		t.Fatal(firstPage, err)
	}
	check(repo.AcknowledgeNotification(ctx, member, notification.ID, true))
	secondPage, err := repo.Notifications(ctx, member, "", firstPage.NextCursor, 2)
	if err != nil || len(secondPage.Items) != 1 || secondPage.Items[0].Category != records.Mention {
		t.Fatal(secondPage, err)
	}
	grants[0].Scope = "own"
	publish(3)
	inbox(member, "", 1, 0)
	if allowed, err := repo.CanPushNotification(ctx, member.SubjectID, changed.ID); err != nil || allowed {
		t.Fatal("revoked item pushed", err)
	}
	if err := repo.AcknowledgeNotification(ctx, member, changed.ID, true); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("hidden item dismissed", err)
	}
	check(repo.ReadAllNotifications(ctx, member, ""))
	if got, err := repo.Favorites(ctx, member, "", 1); err != nil || len(got.Items) != 1 || got.Items[0].RecordID != card.ID || got.NextCursor != "" {
		t.Fatal(got, err)
	}
	if _, err := repo.Comments(ctx, member, other, "", 5); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("inaccessible discussion", err)
	}
	grants[0].Scope = "all"
	publish(1)
	inbox(member, "", 0, 0)
	if _, err := repo.Comments(ctx, member, card, "", 5); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing feed permission", err)
	}
	if token, _, err := repo.CollaborationCursors(ctx, member, card); err != nil || token != "" {
		t.Fatal("inaccessible comment cursor", token, err)
	}
	publish(2)
	inbox(member, "", 2, 1)
	if _, err := repo.PostComment(ctx, member, card, records.CommentInput{ID: records.NewID(), Text: "write"}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing comment permission", err)
	}
	check(repo.ReadAllNotifications(ctx, member, ""))
	inbox(member, "", 2, 0)
	check(repo.Delete(ctx, admin, card.Object, card.ID, 1))
	inbox(member, "", 1, 0)
	check(repo.Purge(ctx, admin, card.Object, card.ID, 2))
	if _, err := repo.Comments(ctx, admin, card, "", 1); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("purged conversation", err)
	}
}

func discussionKey(t *testing.T, repo *aclFixture, admin iam.Principal, name string, scopes ...string) iam.Principal {
	t.Helper()
	accounts := repo.service.Accounts()
	key, err := accounts.IssueRecordKey(t.Context(), admin, name, scopes)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := accounts.AuthenticateKey(t.Context(), key.Token)
	if err != nil {
		t.Fatal(err)
	}
	return actor
}

func TestCollaborationRecordKey(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	reader := discussionKey(t, repo, admin, "Reader", iam.RecordReadScope)
	writer := discussionKey(t, repo, admin, "Writer", iam.RecordWriteScope)
	client := discussionKey(t, repo, admin, "Client", iam.RecordReadScope, iam.RecordWriteScope)
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Discussion", "key": "discussion", "users": []any{
			map[string]any{"id": reader.SubjectID}, map[string]any{"id": writer.SubjectID}, map[string]any{"id": client.SubjectID},
		},
	})
	card := fCreate(t, repo, admin, "Note", map[string]any{"name": "First"})
	ref := records.Ref{Object: "Note", ID: card.ID}
	root, err := repo.PostComment(ctx, admin, ref, records.CommentInput{ID: records.NewID(), Text: "Review"})
	if err != nil {
		t.Fatal(err)
	}
	publish := func(object string, actions ...string) {
		t.Helper()
		var policy records.ObjectACL
		for _, action := range actions {
			policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
		}
		if err := repo.publishACL(ctx, admin, object, policy); err != nil {
			t.Fatal(err)
		}
	}
	publish("Note", "read")
	if _, err := repo.Comments(ctx, client, ref, "", 10); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing feed grant", err)
	}
	publish("Note", "read", "read_feed")
	page, err := repo.Comments(ctx, reader, ref, "", 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != root.ID || page.Items[0].AuthorID != "" {
		t.Fatal("read-only key without User access", page, err)
	}
	if _, err := repo.Comments(ctx, writer, ref, "", 10); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing read scope", err)
	}
	reply := records.CommentInput{ID: records.NewID(), ReplyTo: root.ID, Text: "Reviewed"}
	if _, err := repo.PostComment(ctx, client, ref, reply); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("missing comment grant", err)
	}
	publish("Note", "read", "read_feed", "comment")
	for _, actor := range []iam.Principal{reader, writer} {
		if _, err := repo.PostComment(ctx, actor, ref, reply); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("posting requires both record scopes", actor.KeyScopes, err)
		}
	}
	reply.Mentions = []string{admin.SubjectID}
	if _, err := repo.PostComment(ctx, client, ref, reply); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("inaccessible mention", err)
	}
	publish("User", "read")
	posted, err := repo.PostComment(ctx, client, ref, reply)
	if err != nil || posted.AuthorID != client.SubjectID || posted.ID != reply.ID {
		t.Fatal("API author", posted, err)
	}
	if again, err := repo.PostComment(ctx, client, ref, reply); err != nil || !again.CreatedAt.Equal(posted.CreatedAt) {
		t.Fatal("replayed reply", again, err)
	}
	if _, err := repo.PostComment(ctx, admin, ref, reply); !errors.Is(err, records.ErrConflict) {
		t.Fatal("same ID from another author", err)
	}
	inbox, err := repo.Notifications(ctx, admin, records.Mention, "", 10)
	if err != nil || len(inbox.Items) != 1 || inbox.Items[0].CommentID != reply.ID {
		t.Fatal("mention after replay", inbox, err)
	}
	page, err = repo.Comments(ctx, admin, ref, "", 10)
	if err != nil || len(page.Items) != 2 || page.Items[0].AuthorID != client.SubjectID || page.Items[0].ReplyTo != root.ID {
		t.Fatal("browser discussion after API reply", page, err)
	}
	if _, err := repo.PostComment(ctx, admin, ref, records.CommentInput{
		ID: records.NewID(), Text: "Thanks", Mentions: []string{client.SubjectID},
	}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("API authors cannot receive mentions", err)
	}
	if err := repo.SetFavorite(ctx, client, ref, true); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("key used for a browser favorite", err)
	}
	if _, err := repo.Notifications(ctx, client, "", "", 10); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("key used for a browser inbox", err)
	}
	if err := repo.service.Accounts().RevokeRecordKey(ctx, admin, client.KeyID); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.PostComment(ctx, client, ref, reply); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("replayed reply with revoked key", err)
	}
}

func TestCollaborationBoundAttachments(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	other := discussionMember(t, repo, admin, "second_user")
	first := fCreate(t, repo, admin, "Note", map[string]any{"name": "first"})
	second := fCreate(t, repo, admin, "Note", map[string]any{"name": "second"})
	ref := records.Ref{Object: "Note", ID: first.ID}
	stage := func(owner, record string) string {
		t.Helper()
		id := records.NewID()
		if _, err := pool.Exec(ctx, `INSERT INTO `+recordUploads+`(id,owner_id,object_key,field_key,requested_id,ready,meta) VALUES($1,$2,'Note','$comment',$3,true,'{}')`, id, owner, record); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, "INSERT INTO "+commentUploads+"(file_id,owner_id,record_id) VALUES($1,$2,$3)", id, owner, record); err != nil {
			t.Fatal(err)
		}
		return id
	}
	a, b := stage(admin.SubjectID, first.ID), stage(admin.SubjectID, first.ID)
	in := records.CommentInput{ID: records.NewID()}
	for _, id := range []string{records.NewID(), stage(other.SubjectID, first.ID), stage(admin.SubjectID, second.ID)} {
		in.Attachments = []string{a, id}
		if _, err := repo.PostComment(ctx, admin, ref, in); !errors.Is(err, records.ErrNotFound) {
			t.Fatal("accepted invalid upload", id, err)
		}
	}
	in.Attachments = []string{b, a}
	for range 2 {
		c, err := repo.PostComment(ctx, admin, ref, in)
		if err != nil || !slices.Equal(c.Attachments, in.Attachments) {
			t.Fatal("bind or replay", c, err)
		}
	}
	// Simulate the original store with an existing file-only comment. Startup
	// must request migration and a replay must recognize its original binding.
	if _, err := pool.Exec(ctx, "ALTER TABLE "+recordComments+" DROP COLUMN body_format, DROP COLUMN version, DROP COLUMN status"); err != nil {
		t.Fatal(err)
	}
	if err := repo.service.VerifyCatalog(ctx, repo.catalog); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("old comment store accepted without migration", err)
	}
	if err := repo.service.PublishCatalog(ctx, repo.catalog, false); err != nil {
		t.Fatal(err)
	}
	if err := repo.service.VerifyCatalog(ctx, repo.catalog); err != nil {
		t.Fatal(err)
	}
	in.Format = []records.CommentSpan{}
	if c, err := repo.PostComment(ctx, admin, ref, in); err != nil || c.Version != 1 || c.Deleted || c.Format != nil || !slices.Equal(c.Attachments, in.Attachments) {
		t.Fatal("plain comment changed during migration", c, err)
	}
	in.ID = records.NewID()
	if _, err := repo.PostComment(ctx, admin, ref, in); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("upload rebound", err)
	}
	if page, err := repo.Comments(ctx, admin, ref, "", 10); err != nil || len(page.Items) != 1 || !slices.Equal(page.Items[0].Attachments, in.Attachments) {
		t.Fatal(page, err)
	}
	client := discussionKey(t, repo, admin, "Files", iam.RecordReadScope, iam.RecordWriteScope, "storage:files:read", "storage:files:write")
	fCreate(t, repo, admin, "Group", map[string]any{
		"name": "Readers", "roles": []any{map[string]any{"id": metadata.GeneralRoleID}}, "users": []any{map[string]any{"id": client.SubjectID}},
	})
	if page, err := repo.Comments(ctx, client, ref, "", 10); err != nil || len(page.Items) != 1 || len(page.Items[0].Attachments) != 0 {
		t.Fatal("browser-only attachments", page, err)
	}
	if _, err := repo.PostComment(ctx, client, ref, in); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("binding a comment upload via API key", err)
	}
	page, err := repo.Comments(ctx, admin, ref, "", 10)
	if err != nil || len(page.Items) != 1 || !page.CanAttach || !page.Items[0].CanDelete {
		t.Fatal("missing attachment permission", page, err)
	}
	if err := repo.DeleteComment(ctx, admin, ref, page.Items[0].ID, 1); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{a, b} {
		if _, _, err := repo.Attachment(ctx, admin, id); !errors.Is(err, records.ErrNotFound) {
			t.Fatal("deleted comment file still available", err)
		}
	}
}

// P0 integration: discussion rights are independent of record editing and User visibility.
func TestCollaborationCommentEditing(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	author := discussionMember(t, repo, admin, "comment_author")
	peer := discussionMember(t, repo, admin, "comment_reader")
	role := fCreate(t, repo, admin, "Role", map[string]any{
		"name": "Discussion", "key": "discussion", "users": []any{
			map[string]any{"id": author.SubjectID}, map[string]any{"id": peer.SubjectID},
		},
	})
	publish := func(actions ...string) {
		t.Helper()
		var policy records.ObjectACL
		for _, action := range actions {
			policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
		}
		if err := repo.publishACL(ctx, admin, "Note", policy); err != nil {
			t.Fatal(err)
		}
	}
	publish("read", "read_feed", "comment")
	ref := records.Ref{Object: "Note", ID: fCreate(t, repo, admin, "Note", map[string]any{"name": "Review"}).ID}
	root, err := repo.PostComment(ctx, author, ref, records.CommentInput{ID: records.NewID(), Text: "Review"})
	if err != nil || root.Version != 1 {
		t.Fatal(root, err)
	}
	read := func(actor iam.Principal) records.CommentPage {
		t.Helper()
		page, err := repo.Comments(ctx, actor, ref, "", 10)
		if err != nil || len(page.Items) != 1 {
			t.Fatal(page, err)
		}
		return page
	}
	if own := read(author); !own.CanComment || !own.Items[0].CanEdit || own.Items[0].AuthorID != "" {
		t.Fatal("own comment with hidden User", own)
	}
	if other := read(peer); !other.CanComment || other.Items[0].CanEdit {
		t.Fatal("peer can reply but cannot edit", other)
	}
	change := records.CommentEdit{Version: 1, Text: "Corrected", Format: []records.CommentSpan{{From: 0, To: 9, Bold: true}}}
	edit := func(actor iam.Principal, want error) {
		t.Helper()
		if got := repo.EditComment(ctx, actor, ref, root.ID, change); !errors.Is(got, want) {
			t.Fatalf("edit: got %v, want %v", got, want)
		}
	}
	edit(peer, records.ErrForbidden)
	publish("read", "read_feed")
	if page := read(author); page.CanComment || page.Items[0].CanEdit {
		t.Fatal("read only", page)
	}
	edit(author, records.ErrForbidden)
	publish("read", "comment")
	edit(author, records.ErrForbidden)
	publish("read", "read_feed", "comment")
	edit(author, nil)
	token, _, err := repo.CollaborationCursors(ctx, peer, ref)
	if err != nil || token == "" || token == root.ID {
		t.Fatal("missing live edit", token, err)
	}
	if got := read(peer).Items[0]; got.Version != 2 || got.Text != change.Text || !slices.Equal(got.Format, change.Format) || !got.CreatedAt.Equal(root.CreatedAt) {
		t.Fatal("edited comment", got)
	}
	edit(admin, records.ErrConflict)
	change = records.CommentEdit{Version: 2, Text: "Moderated"}
	edit(admin, nil)
	if got := read(admin).Items[0]; got.AuthorID != author.SubjectID || got.Text != change.Text || got.Version != 3 || !got.CanEdit {
		t.Fatal("moderation changed attribution", got)
	}
	if next, _, err := repo.CollaborationCursors(ctx, peer, ref); err != nil || next == token {
		t.Fatal("missing subsequent edit", next, err)
	}
}

// P0 integration: deletion preserves live replies and never resurrects a reused ID.
func TestCollaborationDeleteThread(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	member := discussionMember(t, repo, admin, "discussion_author")
	fCreate(t, repo, admin, "Group", map[string]any{
		"name": "Readers", "roles": []any{map[string]any{"id": metadata.GeneralRoleID}}, "users": []any{map[string]any{"id": member.SubjectID}},
	})
	ref := records.Ref{Object: "Note", ID: fCreate(t, repo, admin, "Note", map[string]any{"name": "Review"}).ID}
	post := func(actor iam.Principal, parent, text string) records.Comment {
		t.Helper()
		got, err := repo.PostComment(ctx, actor, ref, records.CommentInput{ID: records.NewID(), Text: text, ReplyTo: parent})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	root := post(member, "", "Root")
	reply := post(admin, root.ID, "First")
	last := post(member, reply.ID, "Second")
	read := func(n int) []records.Comment {
		t.Helper()
		page, err := repo.Comments(ctx, member, ref, "", 10)
		if err != nil || len(page.Items) != n {
			t.Fatal(page, err)
		}
		return page.Items
	}
	if items := read(3); !items[2].CanDelete || items[1].CanDelete {
		t.Fatal("wrong delete rights", items)
	}
	if err := repo.DeleteComment(ctx, member, ref, reply.ID, 1); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("deleted someone else's comment", err)
	}
	if err := repo.DeleteComment(ctx, member, ref, root.ID, 2); !errors.Is(err, records.ErrConflict) {
		t.Fatal("ignored stale version", err)
	}
	if err := repo.DeleteComment(ctx, member, ref, root.ID, 1); err != nil {
		t.Fatal(err)
	}
	items := read(3)
	if c := items[2]; !c.Deleted || c.Text != "" || c.CanDelete || c.CanEdit || items[1].ReplyTo != c.ID || items[1].Text != reply.Text {
		t.Fatalf("lost thread or leaked content: %+v", items)
	}
	if _, err := repo.PostComment(ctx, member, ref, root.CommentInput); !errors.Is(err, records.ErrConflict) {
		t.Fatal("replayed deleted post", err)
	}
	if _, err := repo.PostComment(ctx, member, ref, records.CommentInput{ID: records.NewID(), Text: "Late reply", ReplyTo: root.ID}); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("replied to deleted post", err)
	}
	if err := repo.DeleteComment(ctx, admin, ref, reply.ID, 1); err != nil {
		t.Fatal(err)
	}
	if items := read(3); !items[1].Deleted || items[0].ReplyTo != reply.ID || items[0].Text != last.Text {
		t.Fatal(items)
	}
	before, _, err := repo.CollaborationCursors(ctx, member, ref)
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.DeleteComment(ctx, admin, ref, last.ID, 1); err != nil {
		t.Fatal(err)
	}
	if token, _, err := repo.CollaborationCursors(ctx, member, ref); err != nil || token == before {
		t.Fatal("missing live deletion", token, err)
	}
	read(0)
	if _, err := repo.PostComment(ctx, member, ref, last.CommentInput); !errors.Is(err, records.ErrConflict) {
		t.Fatal("replayed deleted leaf", err)
	}
	if inbox, err := repo.Notifications(ctx, admin, "", "", 10); err != nil || len(inbox.Items) != 0 {
		t.Fatal("dangling notification", inbox, err)
	}
}
