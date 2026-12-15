package cli

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/http"
	"syscall"

	"mpcrm/internal/utils/jsonutil"
)

type Client struct{ http *http.Client }

func NewClient(socket string) *Client {
	dialer := net.Dialer{Timeout: defaultLimits.connect}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socket)
		},
		ResponseHeaderTimeout: defaultLimits.headers, DisableKeepAlives: true, DisableCompression: true,
	}
	return &Client{http: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

// Call delivers frames synchronously and ends at the first valid result.
// Callback failures close the response body and cancel the request.
func (c *Client) Call(ctx context.Context, req Request, onFrame func(Frame) error) error {
	if err := req.validate(); err != nil {
		return err
	}
	body, err := json.Marshal(req)
	if err != nil {
		return err
	}
	if len(body) > maxRequest {
		return fmt.Errorf("request exceeds %d bytes", maxRequest)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://unix/command", bytes.NewReader(body))
	if err != nil {
		return err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(httpReq)
	if err != nil {
		return fmt.Errorf("%w: %w", errNoResult, err)
	}
	defer resp.Body.Close()
	media, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || media != mediaNDJSON {
		return fmt.Errorf("%w: unexpected HTTP %d content type %q", errNoResult, resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	reader := bufio.NewReaderSize(resp.Body, maxFrame)
	for {
		raw, err := reader.ReadSlice('\n')
		if err != nil {
			return fmt.Errorf("%w: %w", errNoResult, err)
		}
		f, err := decodeFrame(raw)
		if err != nil {
			if legacyFailure(raw) {
				return &CommandError{Code: "PROTOCOL_MISMATCH", Message: "Application returned a legacy protocol result", ExitCode: 1}
			}
			return fmt.Errorf("%w: %w", errNoResult, err)
		}
		if resp.StatusCode != http.StatusOK && f.Error == nil {
			return fmt.Errorf("%w: unexpected success on HTTP %d", errNoResult, resp.StatusCode)
		}
		if onFrame != nil {
			if err := onFrame(f); err != nil {
				return err
			}
		}
		if f.Type == "result" {
			if f.Error != nil {
				return f.Error
			}
			return nil
		}
	}
}

// A v2 daemon rejects the v3 request using its own error envelope.
func legacyFailure(raw []byte) bool {
	obj, err := jsonutil.ParseObject(raw)
	if err != nil || len(obj) != 3 || obj["type"] != "result" || obj["ok"] != false {
		return false
	}
	fault, _ := obj["error"].(map[string]any)
	code, _ := fault["code"].(string)
	message, _ := fault["message"].(string)
	return len(fault) == 2 && code != "" && message != ""
}

// IsOffline recognizes only failed Unix connects. A stream lost after an
// operation began cannot safely trigger a local fallback or retry.
func IsOffline(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Net == "unix" && op.Op == "dial" && (errors.Is(op.Err, syscall.ENOENT) || errors.Is(op.Err, syscall.ECONNREFUSED))
}
