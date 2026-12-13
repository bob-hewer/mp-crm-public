// Package push owns browser subscription validation and inbox wake-up policy.
package push

import (
	"crypto/ecdh"
	"encoding/base64"
	"errors"
	"net/url"
	"regexp"
	"strings"
)

const (
	MaxEndpointBytes = 2048
	MaxSubscriptions = 16
)

var (
	ErrInvalid  = errors.New("invalid push subscription")
	ErrConflict = errors.New("push subscription conflict")
	serviceHost = regexp.MustCompile(`^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)?push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$`)
)

type Subscription struct {
	Endpoint       string `json:"endpoint"`
	Keys           Keys   `json:"keys"`
	ExpirationTime *int64 `json:"expirationTime,omitempty"`
}

type Keys struct {
	Auth   string `json:"auth"`
	P256dh string `json:"p256dh"`
}

// An endpoint is a capability supplied by a browser. Check the entire
// authority on registration and again before any outbound request.
func ValidEndpoint(endpoint string) bool {
	if len(endpoint) > MaxEndpointBytes || !strings.HasPrefix(endpoint, "https://") {
		return false
	}
	for _, c := range endpoint {
		if c < '!' || c > '~' || c == '\\' || c == '#' {
			return false
		}
	}
	u, err := url.Parse(endpoint)
	return err == nil && u.User == nil && serviceHost.MatchString(u.Host) && u.Path != "" && u.Path != "/"
}

func (s Subscription) Valid() bool {
	if !ValidEndpoint(s.Endpoint) || (s.ExpirationTime != nil && (*s.ExpirationTime <= 0 || *s.ExpirationTime > 9007199254740991)) {
		return false
	}
	public, err := browserKey(s.Keys.P256dh)
	if err != nil {
		return false
	}
	if _, err := ecdh.P256().NewPublicKey(public); err != nil {
		return false
	}
	auth, err := browserKey(s.Keys.Auth)
	return err == nil && len(auth) == 16
}

func browserKey(encoded string) ([]byte, error) {
	if strings.ContainsAny(encoded, "\r\n") {
		return nil, ErrInvalid
	}
	encoding := base64.RawURLEncoding
	if strings.HasSuffix(encoded, "=") {
		encoding = base64.URLEncoding
	}
	return encoding.Strict().DecodeString(encoded)
}
