package clientip

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
)

func request(peer string, forwarded ...string) *http.Request {
	r := httptest.NewRequest("POST", "/iam/login", nil)
	r.RemoteAddr = peer
	for _, value := range forwarded {
		r.Header.Add("X-Forwarded-For", value)
	}
	r.Header.Set("X-Real-IP", "203.0.113.72")
	r.Header.Set("Forwarded", "for=203.0.113.73")
	return r
}

func TestAddressAcceptsOneClientIPOnlyFromConfiguredPeer(t *testing.T) {
	for _, tc := range []struct {
		name      string
		trusted   string
		peer      string
		forwarded []string
		want      string
	}{
		{"direct IPv4 ignores headers", "", "198.51.100.4:62000", []string{"203.0.113.25"}, "198.51.100.4"},
		{"direct IPv6", "", "[2001:db8::1]:32000", nil, "2001:db8::1"},
		{"untrusted neighbor", "192.0.2.1", "192.0.2.2:61000", []string{"203.0.113.25"}, "192.0.2.2"},
		{"trusted IPv4-mapped peer", "192.0.2.1", "[::ffff:192.0.2.1]:61000", []string{"2001:db8::42"}, "2001:db8::42"},
		{"normalized client", "2001:db8::1", "[2001:db8::1]:32000", []string{"::ffff:198.51.100.6"}, "198.51.100.6"},
		{"trusted missing header", "192.0.2.1", "192.0.2.1:61000", nil, ""},
		{"trusted comma chain", "192.0.2.1", "192.0.2.1:61000", []string{"203.0.113.1, 203.0.113.2"}, ""},
		{"trusted duplicate headers", "192.0.2.1", "192.0.2.1:61000", []string{"203.0.113.1", "203.0.113.2"}, ""},
		{"trusted invalid source", "192.0.2.1", "192.0.2.1:61000", []string{"localhost:443"}, ""},
		{"trusted zone", "192.0.2.1", "192.0.2.1:61000", []string{"fe80::a%eth0"}, ""},
		{"invalid peer cannot select address", "192.0.2.1", "bad:port", []string{"203.0.113.1"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ip, err := New(tc.trusted).Addr(request(tc.peer, tc.forwarded...))
			if tc.want == "" {
				if err == nil || ip.IsValid() {
					t.Fatalf("invalid source accepted: %s %v", ip, err)
				}
			} else if err != nil || ip.String() != tc.want {
				t.Fatalf("got %s, %v; want %s", ip, err, tc.want)
			}
		})
	}
	var resolver *Resolver
	if ip, err := resolver.Addr(request("192.0.2.5:5151", "203.0.113.8")); err != nil || ip.String() != "192.0.2.5" {
		t.Fatalf("unconfigured resolver: %s %v", ip, err)
	}
}

func TestNamedProxyTracksCurrentServiceAddressAndLookupFailures(t *testing.T) {
	r := New("proxy")
	current := []netip.Addr{netip.MustParseAddr("172.22.0.4")}
	r.lookup = func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if network != "ip" || host != "proxy" {
			t.Fatal(network, host)
		}
		if len(current) == 0 {
			return nil, errors.New("DNS unavailable")
		}
		return current, nil
	}
	const claimed = "203.0.113.22"
	assertAddr := func(peer, want string) {
		t.Helper()
		got, err := r.Addr(request(peer, claimed))
		if err != nil || got.String() != want {
			t.Fatal(got, err, "want", want)
		}
	}
	assertAddr("172.22.0.4:1234", claimed)
	current = []netip.Addr{netip.MustParseAddr("172.22.0.6")}
	assertAddr("172.22.0.4:1234", "172.22.0.4")
	assertAddr("172.22.0.6:1234", claimed)
	current = nil
	if ip, err := r.Addr(request("172.22.0.6:1234", claimed)); err == nil || ip.IsValid() {
		t.Fatal("unresolved trust returned an address", ip, err)
	}
}
