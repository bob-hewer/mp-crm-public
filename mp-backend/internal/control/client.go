package control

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

	"mpcrm/internal/protocol"
)

type Client struct {
	http    *http.Client
	catalog *protocol.Catalog
}

func NewClient(socket string, c *protocol.Catalog) *Client {
	dialer := net.Dialer{Timeout: connectTimeout}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socket)
		},
		ResponseHeaderTimeout: RequestTimeout, DisableKeepAlives: true, DisableCompression: true,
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
		e, err := decodeEvent(frame, cmd)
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

func decodeEvent(frame []byte, cmd protocol.Command) (Event, error) {
	var obj map[string]any
	if err := protocol.Decode(frame, &obj); err != nil {
		return Event{}, err
	}
	if len(obj) != 3 {
		return Event{}, errors.New("invalid event envelope")
	}
	data, _ := obj["data"].(map[string]any)
	var schema protocol.Message
	var e Event
	switch obj["type"] {
	case "event":
		name, ok := obj["event"].(string)
		if !ok {
			return Event{}, errors.New("missing event name")
		}
		schema, ok = cmd.Events[name]
		if !ok {
			return Event{}, fmt.Errorf("undeclared event %q", name)
		}
		e = Event{Type: "event", Event: name}
	case "result":
		ok, present := obj["ok"].(bool)
		if !present {
			return Event{}, errors.New("result requires boolean ok")
		}
		if !ok {
			fault, _ := obj["error"].(map[string]any)
			code, _ := fault["code"].(string)
			message, _ := fault["message"].(string)
			if len(fault) != 2 || code == "" || message == "" {
				return Event{}, errors.New("invalid command error")
			}
			return failure(code, message), nil
		}
		schema = *cmd.Result
		e = success(nil)
	default:
		return Event{}, errors.New("unknown event type")
	}
	values, err := validate(schema, data)
	if err != nil {
		return Event{}, err
	}
	e.Data = values
	return e, nil
}
