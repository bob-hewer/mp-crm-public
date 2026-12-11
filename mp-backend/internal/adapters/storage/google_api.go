package storageadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/jwt"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/utils/jsonutil"
)

// A client exists for one probe or setup request. Both token exchange and
// Drive API calls use fixed Google origins and refuse credential redirects.
type googleClient struct {
	client *http.Client
	token  *oauth2.Token
}

func newGoogleClient(ctx context.Context, c storage.Config, tr http.RoundTripper, scope string) (googleClient, error) {
	var account struct {
		Email        string `json:"client_email"`
		PrivateKey   string `json:"private_key"`
		PrivateKeyID string `json:"private_key_id"`
	}
	if err := json.Unmarshal([]byte(c.Options["service_account_credentials"]), &account); err != nil {
		return googleClient{}, storage.ErrInvalid
	}
	client := providerAPIClient(tr)
	auth := jwt.Config{Email: account.Email, PrivateKey: []byte(account.PrivateKey), PrivateKeyID: account.PrivateKeyID, TokenURL: googleTokenEndpoint, Scopes: []string{"https://www.googleapis.com/auth/" + scope}}
	token, err := auth.TokenSource(context.WithValue(ctx, oauth2.HTTPClient, client)).Token()
	if err != nil {
		var e *oauth2.RetrieveError
		if errors.As(err, &e) && e.Response != nil && (e.Response.StatusCode == 400 || e.Response.StatusCode == 401 || e.Response.StatusCode == 403) {
			return googleClient{}, storage.ErrProviderDenied
		}
		return googleClient{}, storage.ErrUnavailable
	}
	if !token.Valid() {
		return googleClient{}, storage.ErrUnavailable
	}
	return googleClient{client: client, token: token}, nil
}

func (g googleClient) request(ctx context.Context, method, endpoint string, params url.Values, body io.Reader) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, method, endpoint+"?"+params.Encode(), body)
	if err != nil {
		return nil, storage.ErrUnavailable
	}
	g.token.SetAuthHeader(req)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, storage.ErrUnavailable
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated:
		// A folder page carries its display names and visible parent metadata.
		const limit = 1 << 20
		raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
		if err != nil || len(raw) > limit {
			return nil, storage.ErrUnavailable
		}
		doc, err := jsonutil.ParseObject(raw)
		if err != nil {
			return nil, storage.ErrUnavailable
		}
		return doc, nil
	case http.StatusBadRequest:
		return nil, storage.ErrInvalid
	case http.StatusUnauthorized:
		return nil, storage.ErrProviderDenied
	case http.StatusForbidden:
		// Drive can also use 403 for exhausted capacity or rate limits.
		doc, _ := boundedJSON(resp.Body)
		failure, _ := doc["error"].(map[string]any)
		if failure["status"] == "RESOURCE_EXHAUSTED" {
			return nil, storage.ErrUnavailable
		}
		reasons, _ := failure["errors"].([]any)
		for _, entry := range reasons {
			item, _ := entry.(map[string]any)
			switch item["reason"] {
			case "rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "quotaExceeded", "storageQuotaExceeded", "activeItemCreationLimitExceeded", "teamDriveFileLimitExceeded":
				return nil, storage.ErrUnavailable
			}
		}
		return nil, storage.ErrProviderDenied
	case http.StatusNotFound:
		return nil, storage.ErrNotFound
	case http.StatusConflict:
		return nil, storage.ErrConflict
	default:
		return nil, storage.ErrUnavailable
	}
}
func (g googleClient) get(ctx context.Context, endpoint string, params url.Values) (map[string]any, error) {
	return g.request(ctx, http.MethodGet, endpoint, params, nil)
}
func (g googleClient) folder(ctx context.Context, id, fields string) (map[string]any, error) {
	return g.get(ctx, driveFiles+"/"+url.PathEscape(id), url.Values{"fields": {fields}, "supportsAllDrives": {"true"}})
}
func (g googleClient) create(ctx context.Context, name, parent string) (map[string]any, error) {
	body, err := json.Marshal(struct {
		Name     string   `json:"name"`
		MimeType string   `json:"mimeType"`
		Parents  []string `json:"parents"`
	}{name, driveFolderMIME, []string{parent}})
	if err != nil {
		return nil, storage.ErrInvalid
	}
	return g.request(ctx, http.MethodPost, driveFiles, url.Values{"fields": {browserFolderFields}, "supportsAllDrives": {"true"}}, bytes.NewReader(body))
}
