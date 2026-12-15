package storageadapter

import (
	"context"
	"net"
	"path"
	"regexp"
	"strings"

	"mpcrm/internal/core/storage"
)

var bucketName = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)
var regionName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// S3 uses signed, path-style requests to an existing bucket.
type S3 struct{}

func (S3) Type() string { return "s3" }
func (p S3) Prepare(_ context.Context, c storage.Config) (storage.Config, error) {
	return prepared(c, p.Validate(c))
}

func (p S3) Put(ctx context.Context, c storage.Config, key, src string, limit int64) error {
	return uploadRemote(ctx, p, c, key, src, limit)
}

func (p S3) Get(ctx context.Context, c storage.Config, key, dst string, limit int64) (string, error) {
	return downloadRemote(ctx, p, c, key, dst, limit)
}

func (p S3) Probe(ctx context.Context, c storage.Config) error { return probeRemote(ctx, p, c) }

func (p S3) Validate(c storage.Config) error {
	o := c.Options
	if c.Type != p.Type() || !validRoot(c.Root) || !options(o, []string{"bucket", "access_key_id", "secret_access_key"}, []string{"endpoint", "region"}) {
		return errConfig
	}
	bucket := o["bucket"]
	if !bucketName.MatchString(bucket) || strings.Contains(bucket, "..") || net.ParseIP(bucket) != nil {
		return errConfig
	}
	if region := o["region"]; region != "" && !regionName.MatchString(region) {
		return errConfig
	}
	if e := o["endpoint"]; e != "" {
		if _, ok := parseEndpoint(e, false); !ok {
			return errConfig
		}
	}
	return nil
}

func (p S3) Destination(c storage.Config) string {
	host := "s3.amazonaws.com"
	if endpoint := c.Options["endpoint"]; endpoint != "" {
		u, ok := parseEndpoint(endpoint, false)
		if !ok {
			return ""
		}
		host = u.Host
	}
	return destination(p.Type(), host, c.Options["bucket"], c.Root)
}

func (p S3) SameCredentialTarget(old, next storage.Config) bool { return sameTarget(p, old, next) }
func (S3) remote(_ context.Context, c storage.Config) (remote, error) {
	opts := c.Options

	r := map[string]string{"type": "s3", "provider": "AWS", "env_auth": "false", "access_key_id": opts["access_key_id"], "secret_access_key": opts["secret_access_key"], "force_path_style": "true", "no_check_bucket": "true", "region": "us-east-1"}
	if region := opts["region"]; region != "" {
		r["region"] = region
	}
	if endpoint := opts["endpoint"]; endpoint != "" {
		u, _ := parseEndpoint(endpoint, false)
		r["endpoint"] = u.String()
		r["provider"] = "Other"
	}
	return remote{r, path.Join(opts["bucket"], c.Root)}, nil
}
