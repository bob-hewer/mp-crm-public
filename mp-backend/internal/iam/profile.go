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

// A profile is a projection of the current human's User record. Login and
// membership are never writable through this surface.
type Profile struct {
	SubjectID string `json:"subjectId"`
	Login     string `json:"login"`
	Name      string `json:"name"`
	Version   int64  `json:"version"`
}

type ProfileChange struct {
	Version int64  `json:"version"`
	Name    string `json:"name"`
}

func (c ProfileChange) DisplayName() (string, error) {
	name := strings.TrimSpace(c.Name)
	if c.Version < 1 || name == "" || !utf8.ValidString(c.Name) || strings.IndexFunc(c.Name, unicode.IsControl) >= 0 || utf8.RuneCountInString(name) > MaxProfileName {
		return "", ErrInvalidProfile
	}
	return name, nil
}
