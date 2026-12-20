package storageadapter

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/url"
	"time"

	"mpcrm/internal/core/storage"
)

const yandexRoot = "https://cloud-api.yandex.net/v1/disk"

// Prepare validates an administrator's connection before persistence. Yandex
// requires one authenticated identity lookup, so rotating a token can preserve
// the account independently of credentials and administrator-supplied labels.
func (YandexDisk) Prepare(ctx context.Context, c storage.Config) (storage.Config, error) {
	if c.OAuth {
		return storage.Config{}, errConfig
	}
	return prepare(ctx, c, nil)
}

func prepare(ctx context.Context, c storage.Config, transport http.RoundTripper) (storage.Config, error) {
	verified, err := (diskClient{transport: transport}).verifyAccount(ctx, c)
	if err == storage.ErrProviderDenied || err == storage.ErrInvalid {
		return storage.Config{}, errConfig
	}
	return verified, err
}

func (d diskClient) verifyAccount(ctx context.Context, c storage.Config) (storage.Config, error) {
	proposed := c.Options["user_id"]
	if err := validateDisk(c, true); err != nil {
		return storage.Config{}, storage.ErrInvalid
	}
	c.Options = maps.Clone(c.Options)
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	code, data, err := d.api(ctx, c, http.MethodGet, "", url.Values{"fields": {"user.uid"}})
	if err != nil {
		return storage.Config{}, storage.ErrUnavailable
	}
	if code == 401 || code == 403 {
		return storage.Config{}, storage.ErrProviderDenied
	}
	if code != 200 {
		return storage.Config{}, storage.ErrUnavailable
	}
	user, ok := data["user"].(map[string]any)
	if !ok {
		return storage.Config{}, storage.ErrUnavailable
	}
	id := ""
	switch v := user["uid"].(type) {
	case string:
		id = v
	case json.Number:
		id = v.String()
	}
	if !userID.MatchString(id) {
		return storage.Config{}, storage.ErrUnavailable
	}
	if proposed != "" && proposed != id {
		return storage.Config{}, storage.ErrInvalid
	}
	c.Options["user_id"] = id
	return c, nil
}
