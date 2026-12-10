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
)

type Client struct {
	http    *http.Client
	catalog *Catalog
}

func NewClient(socket string, c *Catalog) *Client {
	dialer := net.Dialer{Timeout: connectTimeout}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socket)
		},
		ResponseHeaderTimeout: requestTimeout, DisableKeepAlives: true, DisableCompression: true,
	}
	return &Client{http: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, catalog: c}
}

// Call delivers frames synchronously and closes the response as soon as the
// terminal arrives. The caller can abort reception by returning a callback error.
func (c *Client) Call(ctx context.Context, name string, params map[string]any, onEvent func(Event) error) error {
	cmd, ok := c.catalog.Command(name)
	if !ok || cmd.Execution != "remote" {
		return fmt.Errorf("unknown remote command %q", name)
	}
	body, err := json.Marshal(request{c.catalog.Version(), name, params})
	if err != nil {
		return err
	}
	if len(body) > maxRequest {
		return fmt.Errorf("request exceeds %d bytes", maxRequest)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://unix/command", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %w", errNoResult, err)
	}
	defer resp.Body.Close()
	media, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || media != mediaNDJSON {
		return fmt.Errorf("%w: unexpected HTTP %d content type %q", errNoResult, resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	// ReadSlice requires a delimiter, unlike Scanner, which would accept a
	// truncated final line at EOF. The buffer bounds even an unterminated frame.
	reader := bufio.NewReaderSize(resp.Body, maxFrame)
	for {
		frame, err := reader.ReadSlice('\n')
		if err != nil {
			return fmt.Errorf("%w: %w", errNoResult, err)
		}
		e, err := decodeEvent(frame)
		if err != nil {
			return fmt.Errorf("%w: %w", errNoResult, err)
		}
		if resp.StatusCode != http.StatusOK && e.Error == nil {
			return fmt.Errorf("%w: unexpected success on HTTP %d", errNoResult, resp.StatusCode)
		}
		if onEvent != nil {
			if err := onEvent(e); err != nil {
				return err
			}
		}
		if e.Type == "result" {
			if e.Error != nil {
				return e.Error
			}
			return nil
		}
	}
}

// IsOffline identifies connections that never reached an application. Errors
// after connection (including EOF before the terminal) carry no such guarantee.
func IsOffline(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial" && op.Net == "unix" &&
		(errors.Is(op.Err, syscall.ENOENT) || errors.Is(op.Err, syscall.ECONNREFUSED))
}

func decodeEvent(frame []byte) (Event, error) {
	var obj map[string]any
	if err := Decode(frame, &obj); err != nil {
		return Event{}, err
	}
	message, hasMessage := obj["message"].(string)
	data, hasData := obj["data"].(map[string]any)
	switch obj["type"] {
	case "event":
		name, _ := obj["event"].(string)
		if len(obj) != 4 || name == "" || !hasMessage || !hasData {
			return Event{}, errors.New("invalid event envelope")
		}
		return Event{Type: "event", Event: name, Message: message, Data: data}, nil
	case "result":
		ok, present := obj["ok"].(bool)
		if !present {
			return Event{}, errors.New("result requires boolean ok")
		}
		if ok {
			if len(obj) != 4 || !hasMessage || !hasData {
				return Event{}, errors.New("invalid success envelope")
			}
			return success(Reply{Message: message, Data: data}), nil
		}
		fault, _ := obj["error"].(map[string]any)
		code, _ := fault["code"].(string)
		detail, _ := fault["message"].(string)
		if len(obj) != 3 || len(fault) != 2 || code == "" || detail == "" {
			return Event{}, errors.New("invalid error envelope")
		}
		return failure(code, detail), nil
	default:
		return Event{}, errors.New("unknown event type")
	}
}
