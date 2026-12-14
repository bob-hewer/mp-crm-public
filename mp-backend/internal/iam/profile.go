package iam

import (
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	MaxProfileName     = 255
	InvitationLifetime = 24 * time.Hour
)

var ErrInvalidProfile = errors.New("invalid profile")

// The signed-in human can see both identifiers. Only the name is editable.
type Profile struct {
	SubjectID string `json:"subjectId"`
	Login     string `json:"login"`
	Email     string `json:"email,omitempty"`
	Name      string `json:"name"`
	Version   int64  `json:"version"`
}

type ProfileChange struct {
	Version int64  `json:"version"`
	Name    string `json:"name"`
}

func (c ProfileChange) DisplayName() (string, error) {
	if c.Version < 1 {
		return "", ErrInvalidProfile
	}
	return displayName(c.Name)
}

func displayName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" || !utf8.ValidString(raw) || strings.IndexFunc(raw, unicode.IsControl) >= 0 || utf8.RuneCountInString(name) > MaxProfileName {
		return "", ErrInvalidProfile
	}
	return name, nil
}
