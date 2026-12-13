package records

import (
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxCommentBytes       = 16 << 10
	MaxMentions           = 50
	MaxCommentAttachments = 20
	MaxCollaborationPage  = 100
)

// Comment IDs are supplied by the browser. Resending the same creation
// after losing the response must not deliver another notification.
type CommentInput struct {
	ID          string   `json:"id"`
	Text        string   `json:"text"`
	ReplyTo     string   `json:"replyTo,omitempty"`
	Mentions    []string `json:"mentions,omitempty"`
	Attachments []string `json:"attachments,omitempty"`
}

func (in CommentInput) Validate() error {
	if !ValidID(in.ID) || (in.ReplyTo != "" && (!ValidID(in.ReplyTo) || in.ReplyTo == in.ID)) ||
		len(in.Text) > MaxCommentBytes || !utf8.ValidString(in.Text) || strings.ContainsRune(in.Text, '\x00') ||
		(strings.TrimSpace(in.Text) == "" && len(in.Attachments) == 0) ||
		len(in.Mentions) > MaxMentions || len(in.Attachments) > MaxCommentAttachments {
		return ErrInvalid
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

type Comment struct {
	CommentInput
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
	Mention        NotificationCategory = "mention"
	Reply          NotificationCategory = "reply"
	FavoriteChange NotificationCategory = "favorite"
	TaskAssignment NotificationCategory = "task_assignment"
	TaskReminder   NotificationCategory = "task_reminder"
	TaskDigest     NotificationCategory = "task_digest"
)

func (category NotificationCategory) Valid() bool {
	return category == Mention || category == Reply || category == FavoriteChange || category == TaskAssignment || category == TaskReminder || category == TaskDigest
}

// The inbox contains references only. The client must resolve a reference
// through the corresponding authorized card, comment or history read.
type Notification struct {
	ID        string               `json:"id"`
	Object    string               `json:"object"`
	RecordID  string               `json:"recordId"`
	CommentID string               `json:"commentId,omitempty"`
	Category  NotificationCategory `json:"category"`
	CreatedAt time.Time            `json:"createdAt"`
	ReadAt    *time.Time           `json:"readAt,omitempty"`
}

type CollaborationPage[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

type Inbox struct {
	CollaborationPage[Notification]
	Unread int64 `json:"unread"`
}
