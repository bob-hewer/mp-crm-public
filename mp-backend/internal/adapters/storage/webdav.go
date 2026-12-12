package storageadapter

import (
	"bytes"
	"context"
	"net/http"
	"path"
	"strings"

	"mpcrm/internal/core/storage"
)

// WebDAV uses an authenticated HTTPS collection.
type WebDAV struct{ transport http.RoundTripper }

func (WebDAV) Type() string { return "webdav" }
func (p WebDAV) Prepare(_ context.Context, c storage.Config) (storage.Config, error) {
	return prepared(c, p.Validate(c))
}

func (p WebDAV) Put(ctx context.Context, c storage.Config, key, src string, limit int64) error {
	return uploadRemote(ctx, p, c, key, src, limit)
}

func (p WebDAV) Get(ctx context.Context, c storage.Config, key, dst string, limit int64) (string, error) {
	return downloadRemote(ctx, p, c, key, dst, limit)
}

func (p WebDAV) Probe(ctx context.Context, c storage.Config) error {
	return probe(ctx, p.Validate(c), func(ctx context.Context) error {
		if err := checkWebDAVCollection(ctx, c, p.transport); err != nil {
			return err
		}
		target, err := p.remote(ctx, c)
		if err != nil {
			return err
		}
		return target.probe(ctx)
	})
}

func (p WebDAV) Validate(c storage.Config) error {
	o := c.Options
	if c.Type != p.Type() || !validRoot(c.Root) || !options(o, []string{"url", "user", "password"}, nil) {
		return errConfig
	}
	if _, ok := parseEndpoint(o["url"], true); !ok {
		return errConfig
	}
	return nil
}

func (p WebDAV) Destination(c storage.Config) string {
	u, ok := parseEndpoint(c.Options["url"], true)
	if !ok {
		return ""
	}
	return destination(p.Type(), u.Host, path.Join(u.Path, "/", c.Root))
}

// Some WebDAV servers scope a collection URL to the authenticated user.
func (p WebDAV) SameCredentialTarget(old, next storage.Config) bool {
	return sameTarget(p, old, next) && old.Options["user"] == next.Options["user"]
}

func (WebDAV) remote(ctx context.Context, c storage.Config) (remote, error) {
	opts := c.Options

	// obscure is rclone's required password representation. The plaintext is
	// written only to stdin. This format is reversible and remains a secret.
	var encoded bytes.Buffer
	cmd := command(ctx, nil, "obscure", "-")
	cmd.Stdin = strings.NewReader(opts["password"] + "\n")
	cmd.Stdout = &encoded
	if err := cmd.Run(); err != nil {
		return remote{}, storage.ErrUnavailable
	}
	u, _ := parseEndpoint(opts["url"], true)
	return remote{map[string]string{"type": "webdav", "vendor": "other", "url": u.String(), "user": opts["user"], "pass": strings.TrimSpace(encoded.String())}, c.Root}, nil
}
