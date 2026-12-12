package app

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"syscall"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/push"
	"mpcrm/internal/postgres"
)

func registerPush(handlers *jobs.Registry, store *postgres.RecordRepository, origin string) {
	worker := push.Worker{Store: store, Send: pushSender(pushClient(), origin)}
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

func pushClient() *http.Client {
	dialer := net.Dialer{Control: checkPushAddress}
	transport := &http.Transport{
		DialContext: dialer.DialContext, ForceAttemptHTTP2: true,
		IdleConnTimeout: 30 * time.Second, MaxIdleConns: 8,
		MaxResponseHeaderBytes: 16 << 10, DisableCompression: true,
	}
	return &http.Client{Transport: transport, Timeout: 8 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

var sharedNetwork = netip.MustParsePrefix("100.64.0.0/10")

// net.Dialer calls Control with the actual address selected for this socket,
// after DNS. Never use a proxy or allow a redirect to choose another host.
func checkPushAddress(_, address string, _ syscall.RawConn) error {
	remote, err := netip.ParseAddrPort(address)
	ip := remote.Addr().Unmap()
	if err != nil || remote.Port() != 443 || !ip.IsGlobalUnicast() || ip.IsPrivate() || sharedNetwork.Contains(ip) {
		return errors.New("unsupported push destination")
	}
	return nil
}
