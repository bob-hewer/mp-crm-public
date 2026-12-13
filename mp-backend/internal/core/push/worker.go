package push

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records/identity"
)

const (
	Group      = "webhooks"
	WakeKind   = "inbox_push"
	ExpireKind = "expire_push_subscription"
)

// Only opaque references belong in durable job input. Load the current
// credentials separately after confirming that the notification is visible.
type Request struct {
	SubscriptionID string `json:"subscriptionId"`
	NotificationID string `json:"notificationId,omitempty"`
}

type Target struct {
	Subscription Subscription `json:"-"`
	PublicKey    string       `json:"-"`
	PrivateKey   string       `json:"-"`
}

type Store interface {
	CanPushNotification(context.Context, string, string) (bool, error)
	PushTarget(context.Context, jobs.Job, string) (Target, bool, error)
	RetirePush(context.Context, jobs.Job, string) (jobs.Step, error)
}

type Worker struct {
	Store Store
	Send  func(context.Context, Target) (int, error)
}

var retryDelivery = errors.New("push delivery unavailable")

func (w Worker) Run(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	var req Request
	if j.Group != Group || j.ScheduleID != "" || !identity.Valid(j.SubjectID) ||
		json.Unmarshal(j.Payload, &req) != nil || !identity.Valid(req.SubscriptionID) {
		return jobs.Step{}, jobs.ErrPermanent
	}
	if j.Kind == ExpireKind && req.NotificationID == "" {
		return w.Store.RetirePush(ctx, j, req.SubscriptionID)
	}
	if j.Kind != WakeKind || !identity.Valid(req.NotificationID) {
		return jobs.Step{}, jobs.ErrPermanent
	}

	visible, err := w.Store.CanPushNotification(ctx, j.SubjectID, req.NotificationID)
	if err != nil {
		return jobs.Step{}, err
	}
	if !visible {
		return jobs.Step{Done: true}, nil
	}
	target, ok, err := w.Store.PushTarget(ctx, j, req.SubscriptionID)
	if err != nil {
		return jobs.Step{}, err
	}
	if !ok {
		return jobs.Step{Done: true}, nil
	}
	if !target.Subscription.Valid() {
		return jobs.Step{}, jobs.ErrPermanent
	}

	// No SQL connection or business transaction spans the network request.
	status, err := w.Send(ctx, target)
	switch {
	case err != nil || status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status >= 500:
		return jobs.Step{}, retryDelivery
	case status == http.StatusNotFound || status == http.StatusGone:
		return w.Store.RetirePush(ctx, j, req.SubscriptionID)
	case status >= 200 && status < 300:
		return jobs.Step{Done: true, Processed: 1}, nil
	default:
		return jobs.Step{}, jobs.ErrPermanent
	}
}
