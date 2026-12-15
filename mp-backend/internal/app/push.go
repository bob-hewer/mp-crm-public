package app

import (
	"context"
	"errors"
	"net/http"
	"strings"

	webpush "github.com/SherClockHolmes/webpush-go"
	"mpcrm/internal/adapters/outbound"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/push"
	"mpcrm/internal/postgres"
)

func registerPush(handlers *jobs.Registry, store *postgres.RecordRepository, origin string) {
	worker := push.Worker{Store: store, Send: pushSender(outbound.HTTPClient(), origin)}
	handlers.Register(push.Group, push.WakeKind, worker.Run, nil)
	handlers.Register(push.Group, push.ExpireKind, worker.Run, nil)
}

func pushSender(client *http.Client, origin string) func(context.Context, push.Target) (int, error) {
	// webpush-go adds mailto: for non-HTTPS contacts.
	if !strings.HasPrefix(origin, "https://") {
		origin = "postmaster@localhost"
	}
	return func(ctx context.Context, target push.Target) (int, error) {
		sub := target.Subscription
		// The ciphertext carries only the Web Push delimiter and padding. A
		// service worker must read the authorized inbox after waking up.
		response, err := webpush.SendNotificationWithContext(ctx, nil, &webpush.Subscription{
			Endpoint: sub.Endpoint, Keys: webpush.Keys{Auth: sub.Keys.Auth, P256dh: sub.Keys.P256dh},
		}, &webpush.Options{
			HTTPClient: client, Subscriber: origin, TTL: 600, RecordSize: 128, Topic: "inbox",
			VAPIDPublicKey: target.PublicKey, VAPIDPrivateKey: target.PrivateKey,
		})
		if err != nil {
			return 0, errors.New("push service unavailable")
		}
		defer response.Body.Close()
		return response.StatusCode, nil
	}
}
