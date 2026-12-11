// Package storageadapter transfers opaque objects between a private staging file and a
// configured CRM storage connection. It does not publish file metadata or choose copies.
package storageadapter

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

var (
	errConfig = errors.New("invalid storage configuration")
	errKey    = errors.New("invalid storage object key")
	pathPart  = regexp.MustCompile(`^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_. -]{0,127}$`)
)

func validRoot(s string) bool {
	if s == "" {
		return true
	}
	if len(s) > 512 {
		return false
	}
	for seg := range strings.SplitSeq(s, "/") {
		if !pathPart.MatchString(seg) || strings.HasSuffix(seg, " ") || strings.HasSuffix(seg, ".") {
			return false
		}
	}
	return true
}

func splitKey(s string) (string, string, error) {
	kind, id, ok := strings.Cut(s, "/")
	if !ok || !identity.Valid(id) || !storage.ValidPurpose(kind) {
		return "", "", errKey
	}
	return kind, id, nil
}

func options(o map[string]string, required, optional []string) bool {
	for _, name := range required {
		if o[name] == "" {
			return false
		}
	}
	for name, value := range o {
		if value == "" || len(value) > 16384 || !utf8.ValidString(value) {
			return false
		}
		if name != "service_account_credentials" && strings.IndexFunc(value, unicode.IsControl) >= 0 {
			return false
		}
		if !slices.Contains(required, name) && !slices.Contains(optional, name) {
			return false
		}
	}
	return true
}

func parseEndpoint(s string, allowPath bool) (*url.URL, bool) {
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || strings.ContainsAny(s, "#\\") || strings.Contains(u.Host, "%") || strings.Contains(strings.ToLower(u.EscapedPath()), "%2f") {
		return nil, false
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return nil, false
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if p := u.Port(); p != "" && p != "443" {
		n, e := strconv.ParseUint(p, 10, 16)
		if e != nil || n == 0 {
			return nil, false
		}
		host = net.JoinHostPort(strings.Trim(host, "[]"), strconv.FormatUint(n, 10))
	}
	u.Host = host
	route := strings.TrimSuffix(strings.TrimPrefix(u.Path, "/"), "/")
	if !validRoot(route) || (!allowPath && route != "") || strings.Contains(u.Path, "//") {
		return nil, false
	}
	u.RawPath = ""
	u.Path = ""
	if route != "" {
		u.Path = "/" + route
	}
	return u, true
}

// Destination digests are part of the persisted catalog. Keep the provider's
// original ordered components so credential rotation and duplicate checks
// continue to recognize connections created by previous releases.
func destination(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:])
}

func prepared(c storage.Config, err error) (storage.Config, error) {
	if err != nil {
		return storage.Config{}, err
	}
	return c, nil
}

type destinationRule interface {
	Type() string
	Destination(storage.Config) string
}

func sameTarget(p destinationRule, old, next storage.Config) bool {
	return old.Type == p.Type() && next.Type == old.Type && p.Destination(old) == p.Destination(next)
}
