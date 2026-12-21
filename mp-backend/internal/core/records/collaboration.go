package records

import (
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	MaxCommentBytes       = 16 << 10
	MaxCommentSpans       = 256
	MaxCommentHrefBytes   = 2048
	MaxCommentLinksBytes  = 16 << 10
	MaxMentions           = 50
	MaxCommentAttachments = 20
	MaxCollaborationPage  = 100
)

// CommentSpan applies marks to [From, To) in Unicode code points of Text.
// Adjacent spans can share a boundary. Inline code excludes other marks.
type CommentSpan struct {
	From   int    `json:"from"`
	To     int    `json:"to"`
	Bold   bool   `json:"bold,omitempty"`
	Italic bool   `json:"italic,omitempty"`
	Strike bool   `json:"strike,omitempty"`
	Code   bool   `json:"code,omitempty"`
	Href   string `json:"href,omitempty"`
}

func (s CommentSpan) validMarks() bool {
	styled := s.Bold || s.Italic || s.Strike
	if s.Code {
		return !styled && s.Href == ""
	}
	if s.Href == "" {
		return styled
	}
	if len(s.Href) > MaxCommentHrefBytes || !utf8.ValidString(s.Href) || strings.ContainsRune(s.Href, '\\') ||
		strings.IndexFunc(s.Href, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
		return false
	}
	u, err := url.Parse(s.Href)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.User == nil
}

// Comment IDs are supplied by the client. Resending the same creation
// after losing the response must not deliver another notification.
type CommentInput struct {
	ID          string        `json:"id"`
	Text        string        `json:"text"`
	Format      []CommentSpan `json:"format,omitempty"`
	ReplyTo     string        `json:"replyTo,omitempty"`
	Mentions    []string      `json:"mentions,omitempty"`
	Attachments []string      `json:"attachments,omitempty"`
}

func (in CommentInput) Validate() error {
	if !ValidID(in.ID) || (in.ReplyTo != "" && (!ValidID(in.ReplyTo) || in.ReplyTo == in.ID)) ||
		len(in.Text) > MaxCommentBytes || !utf8.ValidString(in.Text) || strings.ContainsRune(in.Text, '\x00') ||
		(strings.TrimSpace(in.Text) == "" && len(in.Attachments) == 0) ||
		len(in.Mentions) > MaxMentions || len(in.Attachments) > MaxCommentAttachments || len(in.Format) > MaxCommentSpans {
		return ErrInvalid
	}
	if len(in.Format) > 0 {
		length := utf8.RuneCountInString(in.Text)
		var end, linkBytes int
		for _, span := range in.Format {
			linkBytes += len(span.Href)
			if span.From < end || span.To <= span.From || span.To > length || linkBytes > MaxCommentLinksBytes || !span.validMarks() {
				return ErrInvalid
			}
			end = span.To
		}
	}
	for _, ids := range [][]string{in.Mentions, in.Attachments} {
		seen := map[string]bool{}
		for _, id := range ids {
			if !ValidID(id) || seen[id] {
				return ErrInvalid
			}
			seen[id] = true
		}
	}
	return nil
}

// CommentEdit changes only the body. Replies, recipients and uploads keep
// their original associations and do not trigger another delivery.
type CommentEdit struct {
	Version int64         `json:"version"`
	Text    string        `json:"text"`
	Format  []CommentSpan `json:"format,omitempty"`
}

func (edit CommentEdit) Validate(id string) error {
	if edit.Version < 1 || edit.Version > MaxSafeInteger {
		return ErrInvalid
	}
	return (CommentInput{ID: id, Text: edit.Text, Format: edit.Format}).Validate()
}

type CommentPage struct {
	CollaborationPage[Comment]
	CanAttach  bool `json:"canAttach"`
	CanComment bool `json:"canComment"`
}

type Comment struct {
	CommentInput
	Version   int64     `json:"version"`
	CanDelete bool      `json:"canDelete,omitempty"`
	Deleted   bool      `json:"deleted,omitempty"`
	CanEdit   bool      `json:"canEdit,omitempty"`
	AuthorID  string    `json:"authorId,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

type Favorite struct {
	Object    string    `json:"object"`
	RecordID  string    `json:"recordId"`
	CreatedAt time.Time `json:"createdAt"`
}

type NotificationCategory string

const (
	Mention         NotificationCategory = "mention"
	Reply           NotificationCategory = "reply"
	FavoriteChange  NotificationCategory = "favorite"
	TaskAssignment  NotificationCategory = "task_assignment"
	TaskReminder    NotificationCategory = "task_reminder"
	TaskDigest      NotificationCategory = "task_digest"
	WebhookDisabled NotificationCategory = "webhook_disabled"
)

func (category NotificationCategory) Valid() bool {
	return category == Mention || category == Reply || category == FavoriteChange || category == TaskAssignment || category == TaskReminder || category == TaskDigest || category == WebhookDisabled
}

// Record notices contain references only. An administrator alert instead
// identifies the disabled webhook with its current, authorized label.
type Notification struct {
	ID           string               `json:"id"`
	Object       string               `json:"object,omitempty"`
	RecordID     string               `json:"recordId,omitempty"`
	WebhookID    string               `json:"webhookId,omitempty"`
	WebhookLabel string               `json:"webhookLabel,omitempty"`
	CommentID    string               `json:"commentId,omitempty"`
	Category     NotificationCategory `json:"category"`
	CreatedAt    time.Time            `json:"createdAt"`
	ReadAt       *time.Time           `json:"readAt,omitempty"`
}

type CollaborationPage[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

type Inbox struct {
	CollaborationPage[Notification]
	Unread int64 `json:"unread"`
}
