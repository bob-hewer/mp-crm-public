// Package integrations owns the contracts for communicating with external systems.
package integrations

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

const (
	OutboundGroup    = "webhooks"
	OutboundKind     = "record_webhook"
	MaxSubscriptions = 64
	MaxEndpointBytes = 2048
	MaxDeliveryBytes = 4 << 20
)

type Subscribe struct {
	KeyID    string   `json:"keyId"`
	Object   string   `json:"object"`
	Actions  []string `json:"actions"`
	Endpoint string   `json:"endpoint"`
}

// The list response never includes the URL path or signing secret.
type Subscription struct {
	ID      string   `json:"id"`
	KeyID   string   `json:"keyId"`
	Object  string   `json:"object"`
	Actions []string `json:"actions"`
	Origin  string   `json:"origin"`
}

type IssuedSubscription struct {
	Subscription
	Secret string `json:"secret"`
}

type DeliveryRequest struct {
	KeyID          string `json:"keyId"`
	SubscriptionID string `json:"subscriptionId"`
	EventID        int64  `json:"eventId"`
}

type Destination struct {
	Subscription
	Sealed []byte
}

type DeliveryTarget struct {
	Destination
	Event records.HistoryItem
}

type OutboundStore interface {
	CreateWebhook(context.Context, access.Principal, Subscription, []byte, []byte) error
	ListWebhooks(context.Context, access.Principal, string) ([]Subscription, error)
	DeleteWebhook(context.Context, access.Principal, string) error
	WorkflowDestination(context.Context, access.Principal, string) (Destination, error)
	WebhookTarget(context.Context, jobs.Job, DeliveryRequest) (DeliveryTarget, bool, error)
}

type Send func(context.Context, string, string, []byte, []byte, map[string]string) (int, error)

type Outbound struct {
	store  OutboundStore
	cipher cipher.AEAD
	send   Send
}

func NewOutbound(store OutboundStore, key []byte, send Send) (*Outbound, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	return &Outbound{store: store, cipher: aead, send: send}, nil
}

// Canonical DNS names, default HTTPS port only. The HTTP adapter checks
// the actual resolved socket address. No userinfo or secret query strings.
var endpointHost = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`)

func EndpointOrigin(endpoint string) string {
	if len(endpoint) > MaxEndpointBytes || !strings.HasPrefix(endpoint, "https://") {
		return ""
	}
	for _, c := range endpoint {
		if c < '!' || c > '~' || c == '\\' || c == '#' || c == '?' {
			return ""
		}
	}
	u, err := url.Parse(endpoint)
	if err != nil || u.User != nil || len(u.Host) > 253 || !endpointHost.MatchString(u.Host) ||
		strings.HasSuffix(u.Host, ".localhost") || strings.HasSuffix(u.Host, ".local") {
		return ""
	}
	return "https://" + u.Host
}

func (s Subscription) valid() bool {
	if !records.ValidID(s.ID) || !records.ValidID(s.KeyID) || !metadata.ValidObjectKey(s.Object) ||
		s.Object == "User" || s.Origin == "" || EndpointOrigin(s.Origin) != s.Origin ||
		len(s.Actions) < 1 || len(s.Actions) > 4 {
		return false
	}
	for i, action := range s.Actions {
		if i > 0 && action <= s.Actions[i-1] {
			return false
		}
		switch action {
		case "create", "update", "delete", "restore":
		default:
			return false
		}
	}
	return true
}

// Bind the encrypted path and HMAC key to this exact subscription and owner.
func (s Subscription) associatedData() []byte {
	return []byte("mpcrm-webhook/1/" + s.ID + "/" + s.KeyID + "/" + s.Object + "/" + strings.Join(s.Actions, ",") + "/" + s.Origin)
}

func (w *Outbound) Subscribe(ctx context.Context, p access.Principal, input Subscribe) (IssuedSubscription, error) {
	sub := Subscription{ID: records.NewID(), KeyID: input.KeyID, Object: input.Object, Actions: slices.Clone(input.Actions), Origin: EndpointOrigin(input.Endpoint)}
	slices.Sort(sub.Actions)
	if !sub.valid() {
		return IssuedSubscription{}, records.ErrInvalid
	}
	var key [32]byte
	rand.Read(key[:])
	sealed := w.cipher.Seal(nil, nil, append(key[:], input.Endpoint...), sub.associatedData())
	digest := sha256.Sum256([]byte(input.Endpoint))
	if err := w.store.CreateWebhook(ctx, p, sub, digest[:], sealed); err != nil {
		return IssuedSubscription{}, err
	}
	return IssuedSubscription{Subscription: sub, Secret: base64.RawURLEncoding.EncodeToString(key[:])}, nil
}

func (w *Outbound) List(ctx context.Context, p access.Principal, keyID string) ([]Subscription, error) {
	if !records.ValidID(keyID) {
		return nil, records.ErrInvalid
	}
	return w.store.ListWebhooks(ctx, p, keyID)
}

func (w *Outbound) Delete(ctx context.Context, p access.Principal, id string) error {
	if !records.ValidID(id) {
		return records.ErrInvalid
	}
	return w.store.DeleteWebhook(ctx, p, id)
}

type EventEnvelope struct {
	DeliveryID     string              `json:"deliveryId"`
	SubscriptionID string              `json:"subscriptionId"`
	Event          records.HistoryItem `json:"event"`
}

var errDelivery = errors.New("webhook delivery unavailable")

func (w *Outbound) Run(ctx context.Context, job jobs.Job) (jobs.Step, error) {
	var req DeliveryRequest
	if job.Group != OutboundGroup || job.Kind != OutboundKind || job.ScheduleID != "" ||
		!records.ValidID(job.ID) || !records.ValidID(job.SubjectID) || json.Unmarshal(job.Payload, &req) != nil ||
		!records.ValidID(req.SubscriptionID) || !records.ValidID(req.KeyID) || req.EventID < 1 {
		return jobs.Step{}, jobs.ErrPermanent
	}
	target, visible, err := w.store.WebhookTarget(ctx, job, req)
	if err != nil {
		return jobs.Step{}, err
	}
	if !visible {
		return jobs.Step{Done: true}, nil
	}
	if !target.valid() || target.ID != req.SubscriptionID || target.KeyID != req.KeyID ||
		target.Event.EventID != req.EventID || target.Object != target.Event.Object || !slices.Contains(target.Actions, target.Event.Action) {
		return jobs.Step{}, jobs.ErrPermanent
	}
	body, err := json.Marshal(EventEnvelope{DeliveryID: job.ID, SubscriptionID: target.ID, Event: target.Event})
	if err != nil {
		return jobs.Step{}, jobs.ErrPermanent
	}
	// The durable job ID survives a lost acknowledgement or a retry with a narrower projection.
	if err := w.deliver(ctx, target.Destination, job.ID, body, nil); err != nil {
		return jobs.Step{}, err
	}
	return jobs.Step{Done: true, Processed: 1}, nil
}

// CheckDestination allows publication to validate a fixed subscription without
// exposing its URL or secret. Execution repeats the lookup using its own actor.
func (w *Outbound) CheckDestination(ctx context.Context, p access.Principal, id string) error {
	if !records.ValidID(id) {
		return records.ErrInvalid
	}
	target, err := w.store.WorkflowDestination(ctx, p, id)
	if err != nil {
		return err
	}
	_, _, err = w.open(target)
	return err
}

func (w *Outbound) SendWorkflow(ctx context.Context, p access.Principal, id, deliveryID string, payload workflows.HTTPPayload) error {
	if !records.ValidID(id) || payload.TimeoutSeconds < 0 || payload.TimeoutSeconds > workflows.MaxHTTPTimeoutSeconds {
		return jobs.ErrPermanent
	}
	target, err := w.store.WorkflowDestination(ctx, p, id)
	if errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrForbidden) || errors.Is(err, access.ErrInvalidCredential) {
		return jobs.ErrPermanent
	}
	if err != nil {
		return err
	}
	if payload.TimeoutSeconds > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Duration(payload.TimeoutSeconds)*time.Second)
		defer cancel()
	}
	return w.deliver(ctx, target, deliveryID, payload.Body, payload.Headers)
}

func (w *Outbound) open(target Destination) (string, []byte, error) {
	raw, err := w.cipher.Open(nil, nil, target.Sealed, target.associatedData())
	if err != nil || !target.valid() || len(raw) <= 32 || EndpointOrigin(string(raw[32:])) != target.Origin {
		return "", nil, records.ErrInvalid
	}
	return string(raw[32:]), raw[:32], nil
}

func (w *Outbound) deliver(ctx context.Context, target Destination, id string, body []byte, headers map[string]string) error {
	endpoint, key, err := w.open(target)
	if err != nil || len(body) > MaxDeliveryBytes {
		return jobs.ErrPermanent
	}
	status, err := w.send(ctx, endpoint, id, body, key, headers)
	switch {
	case errors.Is(err, jobs.ErrPermanent):
		return jobs.ErrPermanent
	case status == http.StatusTooManyRequests:
		var pause *workflows.HTTPThrottle
		if errors.As(err, &pause) {
			return pause
		}
		return &workflows.HTTPThrottle{}
	case err != nil || status == http.StatusRequestTimeout || status == http.StatusTooEarly || status >= 500:
		return errDelivery
	case status >= 200 && status < 300:
		return nil
	default:
		return jobs.ErrPermanent
	}
}
