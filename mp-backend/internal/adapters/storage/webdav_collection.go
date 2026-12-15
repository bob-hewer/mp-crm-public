package storageadapter

import (
	"context"
	"encoding/xml"
	"io"
	"net/http"
	"path"
	"strings"

	"mpcrm/internal/core/storage"
)

// rclone may synthesize a directory entry when its base URL addresses a file.
// Ask for the resource type at the exact configured URL before listing it.
func checkWebDAVCollection(ctx context.Context, c storage.Config, transport http.RoundTripper) error {
	u, ok := parseEndpoint(c.Options["url"], true)
	if !ok {
		return errConfig
	}
	u.Path = strings.TrimSuffix(path.Join("/", u.Path, c.Root), "/") + "/"
	const body = `<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>`
	req, err := http.NewRequestWithContext(ctx, "PROPFIND", u.String(), strings.NewReader(body))
	if err != nil {
		return storage.ErrUnavailable
	}
	req.Header.Set("Depth", "0")
	req.Header.Set("Content-Type", "application/xml; charset=utf-8")
	req.SetBasicAuth(c.Options["user"], c.Options["password"])
	resp, err := providerAPIClient(transport).Do(req)
	if err != nil {
		return storage.ErrUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusMultiStatus {
		return storage.ErrUnavailable
	}
	const max = 64 << 10
	data, err := io.ReadAll(io.LimitReader(resp.Body, max+1))
	if err != nil || len(data) > max {
		return storage.ErrUnavailable
	}
	var result struct {
		XMLName   xml.Name `xml:"DAV: multistatus"`
		Responses []struct {
			Properties []struct {
				Status string `xml:"DAV: status"`
				Prop   struct {
					Type struct {
						Collection *struct{} `xml:"DAV: collection"`
					} `xml:"DAV: resourcetype"`
				} `xml:"DAV: prop"`
			} `xml:"DAV: propstat"`
		} `xml:"DAV: response"`
	}
	if xml.Unmarshal(data, &result) != nil || len(result.Responses) != 1 {
		return storage.ErrUnavailable
	}
	for _, prop := range result.Responses[0].Properties {
		status := strings.Fields(prop.Status)
		if len(status) >= 2 && status[1] == "200" && prop.Prop.Type.Collection != nil {
			return nil
		}
	}
	return storage.ErrUnavailable
}
