// Package outbound supplies a direct, bounded HTTPS transport for push and integrations.
package outbound

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strconv"
	"syscall"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/workflows"
)

var errUnavailable = errors.New("external service unavailable")

// These blocks are not ordinary public destinations even where Go's
// IsGlobalUnicast treats the address as a possible unicast destination.
var excluded = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}
var globalIPv6 = netip.MustParsePrefix("2000::/3")

// Control runs after DNS for each concrete socket, including any fallback.
// No proxy or second name lookup can select a different destination.
func checkAddress(_, address string, _ syscall.RawConn) error {
	remote, err := netip.ParseAddrPort(address)
	ip := remote.Addr().Unmap()
	if err != nil || remote.Port() != 443 || !ip.IsGlobalUnicast() || ip.IsPrivate() ||
		ip.Is6() && (!globalIPv6.Contains(ip) || ip.Zone() != "") {
		return jobs.ErrPermanent
	}
	for _, block := range excluded {
		if block.Contains(ip) {
			return jobs.ErrPermanent
		}
	}
	return nil
}

func HTTPClient() *http.Client {
	dialer := net.Dialer{Control: checkAddress}
	transport := &http.Transport{
		DialContext: dialer.DialContext, ForceAttemptHTTP2: true,
		IdleConnTimeout: 30 * time.Second, MaxIdleConns: 8,
		MaxResponseHeaderBytes: 16 << 10, DisableCompression: true,
	}
	return &http.Client{Transport: transport, Timeout: 8 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

type Client struct{ http *http.Client }

func NewClient() *Client { return &Client{http: HTTPClient()} }

var deliveryKey = regexp.MustCompile(`^[!-~]{1,256}$`)

// Post never returns remote bodies, error messages or URLs to job history.
func (c *Client) Post(ctx context.Context, endpoint, deliveryID string, body, secret []byte, headers map[string]string) (int, error) {
	if integrations.EndpointOrigin(endpoint) == "" || !deliveryKey.MatchString(deliveryID) ||
		len(body) > integrations.MaxDeliveryBytes || !utf8.Valid(body) || len(secret) != sha256.Size {
		return 0, jobs.ErrPermanent
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return 0, jobs.ErrPermanent
	}
	for name, value := range headers {
		if !workflows.ValidHTTPHeader(name, value) {
			return 0, jobs.ErrPermanent
		}
		req.Header.Set(name, value)
	}
	setBodyType(req, body)
	req.Header.Set("Idempotency-Key", deliveryID)
	stamp := strconv.FormatInt(time.Now().Unix(), 10)
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(stamp + "."))
	mac.Write(body)
	req.Header.Set("X-MP-Timestamp", stamp)
	req.Header.Set("X-MP-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	response, err := c.http.Do(req)
	if errors.Is(err, jobs.ErrPermanent) {
		return 0, jobs.ErrPermanent
	}
	if err != nil {
		return 0, errUnavailable
	}
	response.Body.Close()
	if response.StatusCode == http.StatusTooManyRequests {
		return response.StatusCode, &workflows.HTTPThrottle{RetryAfter: response.Header.Get("Retry-After")}
	}
	return response.StatusCode, nil
}
