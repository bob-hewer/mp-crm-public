package postgres

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

const maxSystemPlaintext = 512 << 20
const systemDomain = transfer.SystemFormat + "/1"

type systemRow map[string]json.RawMessage
type systemTables map[string][]systemRow

type systemSnapshot struct {
	Factory     string
	Archives    map[string]map[string]string `json:",omitempty"`
	Retired     []metadata.PurgeTarget       `json:",omitempty"`
	Custom      metadata.Documents
	Tables      systemTables
	Files       map[string][]byte
	WrappingKey []byte
}

func systemError(code string) error {
	return &records.FieldError{Path: "/package/archive", Code: "system_" + code}
}

// The KDF work factor belongs to the format version, never to an untrusted
// envelope. Bound concurrent memory independently of archive size.
var systemKeySlots = make(chan struct{}, 2)

func systemCipher(ctx context.Context, password string, salt []byte) (cipher.AEAD, error) {
	if len(password) < 12 || len(password) > 256 || !utf8.ValidString(password) {
		return nil, systemError("password")
	}
	select {
	case systemKeySlots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	defer func() { <-systemKeySlots }()
	key := argon2.IDKey([]byte(password), salt, 3, 64*1024, 1, 32)
	defer clear(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func sealSystem(ctx context.Context, password string, data systemSnapshot) (transfer.SystemPackage, error) {
	var out transfer.SystemPackage
	var salt [16]byte
	rand.Read(salt[:])
	box, err := systemCipher(ctx, password, salt[:])
	if err != nil {
		return out, err
	}
	var buf bytes.Buffer
	compressed := gzip.NewWriter(&buf)
	raw, err := json.Marshal(data)
	if err != nil {
		return out, err
	}
	if len(raw) > maxSystemPlaintext {
		return out, systemError("size")
	}
	if _, err = compressed.Write(raw); err != nil {
		return out, err
	}
	if err = compressed.Close(); err != nil {
		return out, err
	}
	if base64.StdEncoding.EncodedLen(len(salt)+buf.Len()+box.Overhead()) > transfer.SystemMaxBytes-128 {
		return out, systemError("size")
	}
	encrypted := box.Seal(salt[:], nil, buf.Bytes(), []byte(systemDomain))
	out.Format, out.Version, out.Archive = transfer.SystemFormat, 1, base64.StdEncoding.EncodeToString(encrypted)
	return out, nil
}

func openSystem(ctx context.Context, in transfer.SystemImport) (systemSnapshot, error) {
	var data systemSnapshot
	if in.Package.Format != transfer.SystemFormat || in.Package.Version != 1 {
		return data, systemError("incompatible")
	}
	if len(in.Package.Archive) > transfer.SystemMaxBytes {
		return data, systemError("size")
	}
	encrypted, err := base64.StdEncoding.Strict().DecodeString(in.Package.Archive)
	if err != nil || len(encrypted) < 16 {
		return data, systemError("password")
	}
	box, err := systemCipher(ctx, in.Password, encrypted[:16])
	if err != nil {
		return data, err
	}
	zipped, err := box.Open(nil, nil, encrypted[16:], []byte(systemDomain))
	if err != nil {
		return data, systemError("password")
	}
	gz, err := gzip.NewReader(bytes.NewReader(zipped))
	if err != nil {
		return data, systemError("incompatible")
	}
	defer gz.Close()
	raw, err := io.ReadAll(io.LimitReader(gz, maxSystemPlaintext+1))
	if len(raw) > maxSystemPlaintext {
		return data, systemError("size")
	}
	if err != nil {
		return data, systemError("incompatible")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&data) != nil || decoder.Decode(new(any)) != io.EOF || data.Custom == nil || data.Tables == nil {
		return data, systemError("incompatible")
	}
	return data, nil
}
