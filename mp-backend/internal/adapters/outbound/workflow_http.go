package outbound

import (
	"bytes"
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/utils/jsonutil"
)

// Request uses the same socket, TLS, header-size and redirect policy as the
// signed sender. The job receives parsed data, never the URL or transport error.
func (c *Client) Request(ctx context.Context, deliveryID string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
	var result workflows.HTTPResponse
	if !deliveryKey.MatchString(deliveryID) || !workflows.ValidRequestMethod(p.Method) ||
		p.Origin == "" || integrations.EndpointOrigin(p.URL) != p.Origin ||
		p.TimeoutSeconds < 0 || p.TimeoutSeconds > workflows.MaxRequestSeconds ||
		len(p.Headers) > 20 || len(p.Body) > workflows.MaxRequestBytes || !utf8.Valid(p.Body) {
		return result, jobs.ErrPermanent
	}
	req, err := http.NewRequestWithContext(ctx, p.Method, p.URL, bytes.NewReader(p.Body))
	if err != nil {
		return result, jobs.ErrPermanent
	}
	for key, value := range p.Headers {
		if !workflows.ValidRequestHeader(key, value) || req.Header.Get(key) != "" {
			return result, jobs.ErrPermanent
		}
		req.Header.Set(key, value)
	}
	setBodyType(req, p.Body)
	req.Header.Set("Idempotency-Key", deliveryID)
	if p.RetryCount != nil {
		req.Header.Set("X-MP-Retry-Count", strconv.Itoa(*p.RetryCount))
	}
	timeout := p.TimeoutSeconds
	if timeout == 0 {
		timeout = workflows.MaxRequestSeconds
	}
	client := *c.http
	client.Timeout = time.Duration(timeout) * time.Second
	res, err := client.Do(req)
	if errors.Is(err, jobs.ErrPermanent) {
		return result, jobs.ErrPermanent
	}
	if err != nil {
		return result, errUnavailable
	}
	defer res.Body.Close()
	// Quota responses are scheduling signals, even with a malformed body.
	retryAfter := res.Header.Get("Retry-After")
	if res.StatusCode == http.StatusTooManyRequests {
		return workflows.HTTPResponse{Status: res.StatusCode, RetryAfter: retryAfter}, nil
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, workflows.MaxRequestBytes+1))
	if err != nil {
		return result, errUnavailable
	}
	if len(data) > workflows.MaxRequestBytes || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return result, jobs.ErrPermanent
	}
	contentType, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	var body any = string(data)
	if len(data) > 0 && (contentType == "application/json" || strings.HasSuffix(contentType, "+json")) {
		body, err = jsonutil.ParseValue(data)
		if err != nil {
			return result, jobs.ErrPermanent
		}
		if _, ok := records.QueryScalar("json", body); !ok {
			return result, jobs.ErrPermanent
		}
	}
	// Other definite responses, including 4xx and 5xx, are workflow data.
	return workflows.HTTPResponse{Status: res.StatusCode, RetryAfter: retryAfter, ContentType: contentType, Body: body}, nil
}

func setBodyType(req *http.Request, body []byte) {
	if value := workflows.HTTPContentType(body); value != "" {
		req.Header.Set("Content-Type", value)
	}
}
