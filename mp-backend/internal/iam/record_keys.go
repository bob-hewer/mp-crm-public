package iam

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/storage"
)

const RecordReadScope = "records:read"
const RecordWriteScope = "records:write"

var (
	ErrKeyForbidden      = fmt.Errorf("%w: API key management", access.ErrForbidden)
	ErrInvalidKeyRequest = errors.New("invalid API key request")
	ErrKeyNotFound       = errors.New("API key was not found")
)

// RecordKeyGrant is returned once after the new API identity and key commit.
type RecordKeyGrant struct {
	ID     string   `json:"id"`
	UserID string   `json:"userId"`
	Token  string   `json:"token"`
	Scopes []string `json:"scopes"`
}

// RecordKeyInfo contains only the durable administration metadata. Neither
// the digest nor a live token belongs to a retrievable representation.
type RecordKeyInfo struct {
	ID        string     `json:"id"`
	UserID    string     `json:"userId"`
	Name      string     `json:"name"`
	Scopes    []string   `json:"scopes"`
	CreatedAt time.Time  `json:"createdAt"`
	RevokedAt *time.Time `json:"revokedAt,omitempty"`
}

type RecordKeyPage struct {
	Items []RecordKeyInfo `json:"items"`
	More  bool            `json:"more"`
}

// NormalizeKeySettings accepts an explicit empty scope set for clients that
// only probe the API version. No scope authorizes configuration operations.
func NormalizeKeySettings(name string, scopes []string) (string, []string, error) {
	name = strings.TrimSpace(name)
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > 160 || strings.IndexFunc(name, unicode.IsControl) >= 0 || scopes == nil {
		return "", nil, ErrInvalidKeyRequest
	}
	normalized := slices.Clone(scopes)
	slices.Sort(normalized)
	for i, scope := range normalized {
		if scope != RecordReadScope && scope != RecordWriteScope && !storage.ValidKeyScope(scope) || i > 0 && normalized[i-1] == scope {
			return "", nil, ErrInvalidKeyRequest
		}
	}
	return name, normalized, nil
}
