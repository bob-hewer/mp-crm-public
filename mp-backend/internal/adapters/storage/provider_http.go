package storageadapter

import (
	"errors"
	"io"
	"net/http"

	"golang.org/x/oauth2"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/utils/jsonutil"
)

func boundedJSON(r io.Reader) (map[string]any, error) {
	const max = 16 << 10
	b, err := io.ReadAll(io.LimitReader(r, max+1))
	if err != nil || len(b) > max {
		return nil, storage.ErrUnavailable
	}
	data, err := jsonutil.ParseObject(b)
	if err != nil {
		return nil, storage.ErrUnavailable
	}
	return data, nil
}

func providerAPIClient(transport http.RoundTripper) *http.Client {
	return &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func providerOAuthError(err error) error {
	var e *oauth2.RetrieveError
	if errors.As(err, &e) && e.Response != nil && (e.Response.StatusCode == 400 || e.Response.StatusCode == 401 || e.Response.StatusCode == 403) {
		return storage.ErrProviderDenied
	}
	return storage.ErrUnavailable
}
