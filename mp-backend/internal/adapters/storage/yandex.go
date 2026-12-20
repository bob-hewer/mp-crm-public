package storageadapter

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"mpcrm/internal/core/storage"
)

// YandexDisk uses a verified Disk account and signed HTTPS transfer URLs.
type YandexDisk struct {
	OAuth func(string) (string, string, bool)
}

func (YandexDisk) Type() string                    { return "yandex_disk" }
func (YandexDisk) Validate(c storage.Config) error { return validateDisk(c, false) }

var userID = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)

func validateDisk(c storage.Config, unverified bool) error {
	o := c.Options
	if c.Type == (YandexDisk{}).Type() && validDiskRoot(c.Root) && options(o, []string{"access_token"}, []string{"user_id"}) && (unverified && o["user_id"] == "" || userID.MatchString(o["user_id"])) && strings.IndexFunc(o["access_token"], unicode.IsSpace) < 0 {
		return nil
	}
	return errConfig
}

func (p YandexDisk) Destination(c storage.Config) string {
	return destination(p.Type(), c.Options["user_id"], c.Root)
}

func (p YandexDisk) SameCredentialTarget(old, next storage.Config) bool {
	return old.OAuth == next.OAuth && sameTarget(p, old, next)
}

func (p YandexDisk) Put(ctx context.Context, c storage.Config, key, file string, limit int64) error {
	return upload(ctx, p.Validate(c), key, file, limit, func(ctx context.Context, _, _ string, src *os.File) error {
		return (diskClient{}).put(ctx, c, key, src, limit)
	})
}

func (p YandexDisk) Get(ctx context.Context, c storage.Config, key, file string, limit int64) (string, error) {
	return download(ctx, p.Validate(c), key, file, limit, func(ctx context.Context, _, _ string, w io.Writer) error {
		return (diskClient{}).get(ctx, c, key, w, limit)
	})
}

func (p YandexDisk) Probe(ctx context.Context, c storage.Config) error {
	return probe(ctx, p.Validate(c), func(ctx context.Context) error { return (diskClient{}).probe(ctx, c) })
}

// Disk uses access-token authentication without rclone's refresh-token requirement.
type diskClient struct{ transport http.RoundTripper }

func (d diskClient) request(ctx context.Context, c storage.Config, method, endpoint string, params url.Values) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, yandexRoot+endpoint+"?"+params.Encode(), nil)
	if err != nil {
		return nil, storage.ErrUnavailable
	}
	req.Header.Set("Authorization", "OAuth "+c.Options["access_token"])
	resp, err := providerAPIClient(d.transport).Do(req)
	if err != nil {
		return nil, storage.ErrUnavailable
	}
	return resp, nil
}

func (d diskClient) api(ctx context.Context, c storage.Config, method, endpoint string, params url.Values) (int, map[string]any, error) {
	resp, err := d.request(ctx, c, method, endpoint, params)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	if method == "PUT" || resp.StatusCode != 200 {
		return resp.StatusCode, nil, nil
	}
	doc, err := boundedJSON(resp.Body)
	return resp.StatusCode, doc, err
}

func (d diskClient) info(ctx context.Context, c storage.Config, p, fields string) (int, map[string]any, error) {
	return d.api(ctx, c, "GET", "/resources", url.Values{"path": {p}, "fields": {fields}, "limit": {"0"}})
}

func (d diskClient) probe(ctx context.Context, c storage.Config) error {
	relative := c.Root
	for {
		status, doc, err := d.info(ctx, c, "disk:/"+relative, "type")
		if err != nil {
			return storage.ErrUnavailable
		}
		if status == 200 && doc["type"] == "dir" {
			return nil
		}
		if status != 404 || relative == "" {
			return storage.ErrUnavailable
		}
		parent := path.Dir(relative)
		if parent == "." {
			parent = ""
		}
		relative = parent
	}
}

func (d diskClient) ensureDirectory(ctx context.Context, c storage.Config, dir string) error {
	status, _, err := d.api(ctx, c, "PUT", "/resources", url.Values{"path": {dir}})
	if err == nil && status == 201 {
		return nil
	}
	if err == nil && status == 409 {
		// 409 can also be a file occupying the intended directory.
		code, doc, probeErr := d.info(ctx, c, dir, "type")
		if probeErr == nil && code == 200 && doc["type"] == "dir" {
			return nil
		}
	}
	return storage.ErrUnavailable
}

func signedDiskURL(u *url.URL) bool {
	if u == nil || u.Scheme != "https" || u.User != nil || u.Fragment != "" || (u.Port() != "" && u.Port() != "443") {
		return false
	}
	host := strings.ToLower(u.Hostname())
	for _, suffix := range []string{".yandex.net", ".yandex.ru", ".yandex.com"} {
		if strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}

func (d diskClient) link(ctx context.Context, c storage.Config, p, method string, overwrite bool) (string, error) {
	params := url.Values{"path": {p}}
	action := "download"
	if method == "PUT" {
		action = "upload"
		params.Set("overwrite", strconv.FormatBool(overwrite))
	}
	status, doc, err := d.api(ctx, c, "GET", "/resources/"+action, params)
	if method == "PUT" && !overwrite && status == http.StatusConflict {
		return "", storage.ErrConflict
	}
	if err != nil || status != 200 || doc["method"] != method || doc["templated"] == true {
		return "", storage.ErrUnavailable
	}
	href, _ := doc["href"].(string)
	u, err := url.Parse(href)
	if err != nil || !signedDiskURL(u) {
		return "", storage.ErrUnavailable
	}
	return href, nil
}

func (d diskClient) transfer(req *http.Request) (*http.Response, error) {
	// A signed URL authorizes only the content transfer. Never attach the Disk
	// API token here, including when a download follows a provider CDN redirect.
	client := &http.Client{Transport: d.transport, CheckRedirect: func(next *http.Request, via []*http.Request) error {
		if len(via) > 4 || !signedDiskURL(next.URL) || next.Method != req.Method {
			return http.ErrUseLastResponse
		}
		next.Header.Del("Referer")
		return nil
	}}
	return client.Do(req)
}

func (d diskClient) get(ctx context.Context, c storage.Config, key string, dst io.Writer, limit int64) error {
	p := "disk:/" + path.Join(c.Root, key)
	signed, err := d.link(ctx, c, p, "GET", false)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "GET", signed, nil)
	if err != nil {
		return storage.ErrUnavailable
	}
	resp, err := d.transfer(req)
	if err != nil {
		return storage.ErrUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return storage.ErrUnavailable
	}
	if resp.ContentLength > limit {
		return storage.ErrTooLarge
	}
	_, err = io.Copy(&limitedWriter{ctx: ctx, dst: dst, remaining: limit}, resp.Body)
	return err
}

func (d diskClient) put(ctx context.Context, c storage.Config, key string, src *os.File, limit int64) error {
	name := path.Join(c.Root, key)
	if err := d.ensureDirectories(ctx, c, path.Dir(name)); err != nil {
		return err
	}
	object := "disk:/" + name
	signed, err := d.link(ctx, c, object, "PUT", true)
	if err != nil {
		return err
	}
	stat, err := src.Stat()
	if err != nil {
		return err
	}
	size := stat.Size()
	if size > limit {
		return storage.ErrTooLarge
	}
	h := sha256.New()
	if _, err = io.Copy(h, io.NewSectionReader(src, 0, size)); err != nil {
		return err
	}
	digest := hex.EncodeToString(h.Sum(nil))
	body := func() (io.ReadCloser, error) {
		if size == 0 {
			return http.NoBody, nil
		}
		return io.NopCloser(io.NewSectionReader(src, 0, size)), nil
	}
	r, _ := body()
	req, err := http.NewRequestWithContext(ctx, "PUT", signed, r)
	if err != nil {
		return storage.ErrUnavailable
	}
	req.ContentLength = size
	req.GetBody = body
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := d.transfer(req)
	if err != nil {
		return storage.ErrUnavailable
	}
	resp.Body.Close()
	if resp.StatusCode != 201 && resp.StatusCode != 202 && resp.StatusCode != 200 {
		return storage.ErrUnavailable
	}
	// An accepted transfer can still be processing. Publish success only after
	// provider metadata identifies the bytes, including idempotent retries.
	deadline, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for {
		code, doc, err := d.info(deadline, c, object, "type,size,sha256")
		if err != nil {
			return storage.ErrUnavailable
		}
		if code != 200 && code != 404 {
			return storage.ErrUnavailable
		}
		count, _ := doc["size"].(json.Number)
		sum, _ := doc["sha256"].(string)
		if code == 200 && doc["type"] == "file" && count.String() == strconv.FormatInt(size, 10) && strings.EqualFold(sum, digest) {
			return nil
		}
		select {
		case <-deadline.Done():
			return storage.ErrUnavailable
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func (d diskClient) ensureDirectories(ctx context.Context, c storage.Config, folder string) error {
	dir := "disk:"
	for segment := range strings.SplitSeq(folder, "/") {
		dir += "/" + segment
		if err := d.ensureDirectory(ctx, c, dir); err != nil {
			return err
		}
	}
	return nil
}

// Disk's DELETE can remove a whole directory. Pin the observed file so a
// concurrent replacement cannot turn the request into a tree removal.
func (d diskClient) removeDiskFile(ctx context.Context, c storage.Config, target, digest string) error {
	sum, err := hex.DecodeString(digest)
	if err != nil || len(sum) != 16 {
		return storage.ErrUnavailable
	}
	status, _, err := d.api(ctx, c, http.MethodDelete, "/resources", url.Values{"path": {target}, "permanently": {"true"}, "md5": {digest}})
	if err != nil {
		return err
	}
	switch status {
	case http.StatusNoContent, http.StatusNotFound:
		return nil
	case http.StatusAccepted:
		// Never follow a supplied operation link. Keep the durable cleanup
		// pending until a subsequent metadata read confirms absence.
		status, _, err = d.info(ctx, c, target, "type")
		if err == nil && status == http.StatusNotFound {
			return nil
		}
	}
	return storage.ErrUnavailable
}
