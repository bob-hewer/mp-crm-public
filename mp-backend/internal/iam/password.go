package iam

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"regexp"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
	"golang.org/x/net/idna"
)

var usernamePattern = regexp.MustCompile(`^[a-z][a-z0-9._]{7,253}$`)
var emailAtom = regexp.MustCompile("^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$")
var emailSuffix = regexp.MustCompile(`^[a-z]{2,63}$`)
var domainLabel = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

func NormalizeLogin(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	for i := range len(s) {
		if s[i] >= utf8.RuneSelf {
			return "", ErrInvalidRegistration
		}
	}
	s = strings.ToLower(s)
	if usernamePattern.MatchString(s) {
		return s, nil
	}
	local, dom, ok := strings.Cut(s, "@")
	if !ok || len(s) > 254 {
		return "", ErrInvalidRegistration
	}
	for _, part := range strings.Split(local, ".") {
		if !emailAtom.MatchString(part) {
			return "", ErrInvalidRegistration
		}
	}
	parts := strings.Split(dom, ".")
	if len(parts) < 2 || !emailSuffix.MatchString(parts[len(parts)-1]) {
		return "", ErrInvalidRegistration
	}
	switch parts[len(parts)-1] {
	case "arpa", "invalid", "local", "localhost", "onion", "test":
		return "", ErrInvalidRegistration
	}
	for _, label := range parts {
		if !domainLabel.MatchString(label) || len(label) >= 4 && label[2:4] == "--" && !strings.HasPrefix(label, "xn--") {
			return "", ErrInvalidRegistration
		}
	}
	unicodeName, err := idna.Lookup.ToUnicode(dom)
	if err != nil {
		return "", ErrInvalidRegistration
	}
	ascii, err := idna.Lookup.ToASCII(unicodeName)
	if err != nil || ascii != dom || len(local)+1+len(unicodeName) > 254 {
		return "", ErrInvalidRegistration
	}
	return s, nil
}

const passwordHeader = "$argon2id$v=19$m=19456,t=2,p=1$"

// Bound process memory spent on password hashing independently of request concurrency.
var hashSlots = make(chan struct{}, 4)

func computePassword(password string, salt []byte) []byte {
	hashSlots <- struct{}{}
	defer func() { <-hashSlots }()
	return argon2.IDKey([]byte(password), salt, 2, 19456, 1, 32)
}
func usablePassword(password string, min int) bool {
	if len(password) > 4*1024 || !utf8.ValidString(password) {
		return false
	}
	n := utf8.RuneCountInString(password)
	return n >= min && n <= 1024
}
func HashPassword(password string) (string, error) {
	if !usablePassword(password, 14) {
		return "", ErrInvalidRegistration
	}
	var salt [16]byte
	rand.Read(salt[:])
	b64 := base64.RawStdEncoding
	return passwordHeader + b64.EncodeToString(salt[:]) + "$" + b64.EncodeToString(computePassword(password, salt[:])), nil
}
func verifyPassword(password, encoded string) bool {
	if !usablePassword(password, 1) || len(encoded) > 160 {
		return false
	}
	parts, ok := strings.CutPrefix(encoded, passwordHeader)
	if !ok {
		return false
	}
	a, b, ok := strings.Cut(parts, "$")
	if !ok {
		return false
	}
	decode := base64.RawStdEncoding.Strict()
	salt, e1 := decode.DecodeString(a)
	expected, e2 := decode.DecodeString(b)
	if e1 != nil || e2 != nil || len(salt) != 16 || len(expected) != 32 || decode.EncodeToString(salt) != a || decode.EncodeToString(expected) != b {
		return false
	}
	return subtle.ConstantTimeCompare(computePassword(password, salt), expected) == 1
}
